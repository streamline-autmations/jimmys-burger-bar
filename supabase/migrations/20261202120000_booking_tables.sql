-- Table picker: a guest may ask for one table, staff assign the real ones, and a
-- confirmed booking holds its tables for the floor plan's hold time. Rules in
-- docs/restaurant-direct/FLOOR-PLAN.md.
--
-- The floor plan itself is the `booking.floor` setting, GENERATED from the
-- tenant config by npm run tenant:sql: {"hold_minutes": 120, "tables": {"T1": 4, ...}}.
-- Without it, a booking that names a table is refused and nothing is locked.
-- hold_minutes must stay under a day (1440): both queries below only look at
-- bookings on the day before, the day itself and the day after.
--
-- Apply to every restaurant project, then run npm run db:fingerprint.

alter table public.bookings
  add column requested_table text,
  add column tables text[] not null default '{}',
  add constraint bookings_requested_table_length check (length(requested_table) <= 20),
  add constraint bookings_tables_count check (cardinality(tables) <= 20);

-- The public form may ask for a table. Only staff (table-wide UPDATE) assign them.
grant insert (requested_table) on table public.bookings to anon;

-- No role checks in here, so SECURITY DEFINER is safe: it needs to read other
-- guests' confirmed bookings, which anon cannot.
create or replace function public.enforce_booking_tables()
returns trigger
language plpgsql
security definer
set search_path to ''
as $function$
declare
  v_floor jsonb := public.setting('booking.floor')::jsonb;
  v_hold interval;
  v_start timestamp := new.booking_date + new.booking_time;
  v_clash text;
begin
  -- Tables are assigned by staff after the request arrives, never on insert.
  if tg_op = 'INSERT' then
    new.tables := '{}';
  end if;

  if new.requested_table is not null
     and (tg_op = 'INSERT' or new.requested_table is distinct from old.requested_table
          or new.guests is distinct from old.guests)
     and (v_floor is null
          or not (v_floor->'tables' ? new.requested_table)
          or new.guests > (v_floor->'tables'->>new.requested_table)::int) then
    raise exception 'invalid table request';
  end if;

  if tg_op = 'UPDATE' and new.tables is distinct from old.tables then
    if v_floor is null
       or exists (select 1 from unnest(new.tables) t where not (v_floor->'tables' ? t))
       or cardinality(new.tables) <> (select count(distinct t) from unnest(new.tables) t) then
      raise exception 'unknown table';
    end if;
  end if;

  if new.status = 'confirmed' and cardinality(new.tables) > 0
     and (tg_op = 'INSERT'
          or new.status is distinct from old.status
          or new.tables is distinct from old.tables
          or new.booking_date is distinct from old.booking_date
          or new.booking_time is distinct from old.booking_time) then
    -- One lock for every confirm: two staff confirming the same table at the
    -- same moment queue here, and the second one sees the first.
    perform pg_advisory_xact_lock(7243002);
    v_hold := make_interval(mins => coalesce((v_floor->>'hold_minutes')::int, 120));
    select string_agg(distinct t, ', ' order by t) into v_clash
    from public.bookings b, unnest(b.tables) t
    where b.id <> new.id
      and b.status = 'confirmed'
      and t = any (new.tables)
      and b.booking_date between new.booking_date - 1 and new.booking_date + 1
      and b.booking_date + b.booking_time < v_start + v_hold
      and v_start < b.booking_date + b.booking_time + v_hold;
    if v_clash is not null then
      raise exception 'table already booked: %', v_clash;
    end if;
  end if;
  return new;
end;
$function$;

create trigger bookings_enforce_tables before insert or update on public.bookings
  for each row execute function public.enforce_booking_tables();

-- What the booking form shows as taken: table ids only, never who has them.
-- `p_exclude` lets staff see a booking's own tables as free while they edit it.
-- It is ignored for everyone else: with it, a booking reference alone would
-- reveal that booking's tables (Codex review 2026-12-02).
create or replace function public.locked_tables(p_date date, p_time time, p_exclude uuid default null)
returns text[]
language sql
stable
security definer
set search_path to ''
as $function$
  with hold as (
    select make_interval(mins => coalesce((public.setting('booking.floor')::jsonb->>'hold_minutes')::int, 120)) as span
  )
  select coalesce(array_agg(distinct t order by t), '{}')
  from public.bookings b, unnest(b.tables) t, hold
  where b.status = 'confirmed'
    and b.id is distinct from (case when public.is_staff() then p_exclude end)
    and b.booking_date between p_date - 1 and p_date + 1
    and b.booking_date + b.booking_time < p_date + p_time + hold.span
    and p_date + p_time < b.booking_date + b.booking_time + hold.span;
$function$;

revoke execute on function public.enforce_booking_tables() from public, anon, authenticated;
revoke execute on function public.locked_tables(date, time, uuid) from public;
grant execute on function public.locked_tables(date, time, uuid) to anon, authenticated;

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
      'seating', new.seating_preference, 'notes', new.notes, 'occasion', new.occasion,
      'table', new.requested_table),
    headers := '{"Content-Type": "application/json"}'::jsonb
  ) into v_req;

  insert into public.notification_log (kind, reference, url, request_id)
  values ('booking', new.id::text, v_url, v_req);
  return new;
end;
$function$;

create or replace function public.queue_notification_email() returns trigger language plpgsql security definer set search_path='' as $$
declare e jsonb; key text; recipient text; subject_id uuid; o record;
  row_data jsonb := to_jsonb(new);
begin
  if public.setting('webhook.status') is null then return new; end if;
  if tg_table_name='orders' then
    if new.status=old.status or coalesce(row_data->>'payment_status','not_required') in ('pending','expired','failed') then return new; end if;
    key := 'order.'||new.status;
    subject_id:=new.id; recipient:=new.email;
    e:=jsonb_build_object('kind',key,'order_no',new.order_no);
    case new.status
      when 'accepted' then e:=e||jsonb_build_object('eta',row_data->'eta');
      when 'ready' then e:=e||jsonb_build_object('order_type',new.order_type);
      when 'out_for_delivery' then if new.order_type<>'delivery' then return new; end if;
      when 'cancelled' then
        if old.status='new' and row_data->>'paid_at' is null then return new; end if;
        if coalesce((row_data->>'payment_review_required')::boolean,false) and old.status='new' then return new; end if;
        e:=e||jsonb_build_object('paid_at',row_data->'paid_at','previouslyAccepted',old.status in ('accepted','preparing','ready','out_for_delivery','completed'));
      when 'preparing','completed' then null;
      else return new;
    end case;
  elsif tg_table_name='bookings' then
    if new.status=old.status or new.status not in ('confirmed','cancelled') then return new; end if;
    key:='booking.'||new.status; subject_id:=new.id; recipient:=new.email;
    e:=jsonb_build_object('kind',key,'booking',jsonb_build_object('date',new.booking_date,'time',new.booking_time,
      'guests',new.guests,'seating',new.seating_preference,'notes',new.notes,
      'occasion',new.occasion,'tables',to_jsonb(new.tables)));
  else
    if new.kind<>'refund' or new.status not in ('refund_pending','refunded') then return new; end if;
    select id,email,order_no into strict o from public.orders where id=new.order_id;
    subject_id:=o.id; recipient:=o.email;
    key:='refund.'||new.id::text;
    e:=jsonb_build_object('kind',case when new.status='refunded' then 'refund.recorded' else 'refund.pending' end,
      'order_no',o.order_no,'amount',new.amount);
  end if;
  insert into public.notification_email_queue(subject_id,event_key,recipient,event)
    values(subject_id,key,recipient,e) on conflict on constraint notification_email_queue_subject_id_event_key_key do nothing;
  perform public.post_notification_emails();
  return new;
end $$;
