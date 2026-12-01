-- Booking occasion: an optional "Birthday", "Corporate function" and so on,
-- chosen from a list in the tenant config. Free text with a length bound rather
-- than an enum, so a restaurant can change its list without a migration.
--
-- Apply to every restaurant project, then run npm run db:fingerprint.

alter table public.bookings
  add column occasion text,
  add constraint bookings_occasion_length check (length(occasion) <= 60);

-- The public form may now send it. authenticated already holds table-wide
-- INSERT (see 20261121120000_bookings_insert_signed_in.sql).
grant insert (occasion) on table public.bookings to anon;

-- Unchanged from 20260915130000_harden_public_writes.sql except the occasion
-- bound. Still SECURITY INVOKER: under DEFINER the owner check waves everyone through.
create or replace function public.sanitise_booking_insert()
returns trigger
language plpgsql
security invoker
set search_path to ''
as $function$
begin
  if current_user not in ('postgres', 'service_role', 'supabase_admin') then
    new.status := 'pending';
    new.created_at := now();
    new.updated_at := now();
    new.review_sent_at := null;

    if new.guests is null or new.guests < 1 or new.guests > 100
       or new.booking_date is null
       or new.booking_date < (now() at time zone 'UTC')::date - 1
       or new.booking_date > (now() at time zone 'UTC')::date + 367
       or length(coalesce(new.name, '')) not between 1 and 100
       or length(coalesce(new.email, '')) not between 3 and 254
       or length(coalesce(new.phone, '')) not between 6 and 30
       or length(coalesce(new.seating_preference, '')) > 50
       or length(coalesce(new.notes, '')) > 500
       or length(coalesce(new.occasion, '')) > 60 then
      raise log 'booking rejected: out-of-range request from % / %', new.email, new.phone;
      raise exception 'invalid booking request';
    end if;
  end if;
  return new;
end;
$function$;

-- The booking request webhook (guest and staff "table request" emails) builds its
-- body here. Unchanged from the baseline except the added 'occasion' key.
create or replace function public.notify_booking_webhook()
 returns trigger
 language plpgsql
 security definer
 set search_path to ''
as $function$
declare v_url text; v_req bigint;
begin
  v_url := public.setting('webhook.booking');
  if v_url is null then
    insert into public.notification_log (kind, reference, url, note)
    values ('booking', new.id::text, null, 'skipped: webhook.booking not configured');
    return new;
  end if;

  select net.http_post(
    url := v_url,
    body := jsonb_build_object(
      'name', new.name, 'email', new.email, 'phone', new.phone, 'guests', new.guests,
      'date', new.booking_date::text, 'time', new.booking_time::text,
      'seating', new.seating_preference, 'notes', new.notes, 'occasion', new.occasion),
    headers := '{"Content-Type": "application/json"}'::jsonb
  ) into v_req;

  insert into public.notification_log (kind, reference, url, request_id)
  values ('booking', new.id::text, v_url, v_req);
  return new;
end;
$function$;
