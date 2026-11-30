-- Lets payments.provider be 'paystack' as well as 'payfast'. Payfast behaviour is
-- unchanged: every check that accepted 'payfast' still does, and accepts 'paystack'
-- too. The functions are edited in place (as 20261116120000 edits create_order) so
-- whatever version a project has keeps everything else exactly as it was.

-- Events record the provider that is switched on, so the three inserts that never
-- name it need no change. A project without the setting keeps the old 'payfast'.
alter table public.payment_events drop constraint payment_events_provider_check;
alter table public.payment_events add constraint payment_events_provider_check check (provider in ('payfast', 'paystack'));
alter table public.payment_events alter column provider set default coalesce(public.setting('payments.provider'), 'payfast');

do $$
declare
  target record; f text; changed text;
begin
  for target in select * from (values
    ('public.create_order(text,text,text,text,text,text,text,text,timestamptz,numeric,boolean,jsonb)',
     'if coalesce(public.setting(''payments.provider''), '''') <> ''payfast'' then',
     'if coalesce(public.setting(''payments.provider''), '''') not in (''payfast'', ''paystack'') then'),
    ('public.prepare_order_payment()',
     'if public.setting(''payments.provider'') = ''payfast'' then',
     'if public.setting(''payments.provider'') in (''payfast'', ''paystack'') then'),
    ('public.begin_payment(text,text,text,text)',
     'if public.setting(''payments.provider'') is distinct from ''payfast'' then',
     'if coalesce(public.setting(''payments.provider''), '''') not in (''payfast'', ''paystack'') then')
  ) as t(signature, old, new) loop
    f := pg_get_functiondef(target.signature::regprocedure);
    changed := replace(f, target.old, target.new);
    if changed = f then raise exception 'unrecognised provider check in %', target.signature; end if;
    if position('''payfast''' in replace(changed, '(''payfast'', ''paystack'')', '')) > 0 then
      raise exception 'another payfast-only check remains in %', target.signature;
    end if;
    execute changed;
  end loop;
end $$;
