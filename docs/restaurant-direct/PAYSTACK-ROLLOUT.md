# Paystack TEST mode on Jimmy's production: rollout

Written 2026-11-30 for branch `restaurant-direct/paystack-test`. Every step below writes to
Jimmy's **production** Supabase project `iqxxmvitbuxlpncpjzkx` or the live site, so each one
is done **one at a time, with Christiaan's go-ahead**, and checked before the next. Nothing
here had been applied when this was written. How the code works: [`PAYMENTS.md`](PAYMENTS.md).

**Test keys only.** The function refuses anything but an `sk_test_` key and refuses every
other project. Until the live key is in (a separate reviewed change, see PAYMENTS.md), **do
not share the production link**: a test card would put an unpaid order on the kitchen screen.

**Decision for Christiaan before (h): what the public site does while it is on test keys.**
(h) deploys to the URL existing customers already use (12 orders since September). Paystack's
test cards are public, so after (h) *anyone* who reaches `/order` can create a "paid" kitchen
ticket without money moving, and pay-on-collection ordering is gone. Not sharing the link does
not stop existing bookmarks, Google results or old WhatsApp links. The two options:

- **Keep online ordering paused** (recommended): leave `ordering.paused = 'true'` after the
  cutover below, and unpause only while Christiaan runs (i), then pause again. Guests see the
  paused message; nothing fake reaches the kitchen. Until the live key, online orders stop.
- **Leave it open:** Jimmy's staff are told that every online order is a test until go-live
  and must be checked in the Paystack dashboard before cooking.

**Decided 2026-11-30 by Christiaan: leave it open.** The site is not publicly launched (the
link has not been shared), so ordering is unpaused after the cutover. Revisit if the link
starts circulating before the live key.

## Before you start

- **No backup exists** (free plan). Take whatever export Christiaan is willing to take first.
- **Pause ordering before (d), and do (d), (e) and (h) back to back, while Jimmy's is closed.**
  From the moment the settings in (d) are applied, the database treats every new order as
  pay-first. The site still live on master knows nothing about payment, so an order placed
  there in the gap (closing does not stop it: guests can pre-order for the next open day, and
  an already-open checkout tab still submits) would be saved as "payment pending", never reach
  the kitchen, and be released 30 minutes later while the guest believes it was placed. With
  `ordering.paused = 'true'` set first, such an order is refused with an error the old site
  shows instead. The settings file keeps an existing pause (`on conflict do nothing`).
- (d) also switches on two things production does not have yet: **trading hours enforcement**
  (orders *and bookings* outside `venue.hours` are refused) and `phone.country_code`. Both are
  in the committed settings file already; this rollout is what applies them.
- Never use `supabase db push` on this project. Its migration history was stamped by
  `apply_migration` with different version numbers, so `db push` would try to re-run all of it.
- Apply SQL through the Supabase MCP (`apply_migration` for the migration, `execute_sql` for
  seed files), one call at a time, never two in parallel, or paste the file into the dashboard
  SQL editor.
- `<ref>` below is `iqxxmvitbuxlpncpjzkx`. CLI commands run from the repo root on this branch,
  logged in (`supabase login`) as the account that owns the project.

Recommended order: (a) (b) (c) (f) (g), then pause, (d) (e) (h) together, then (i). (f) can go before
(d) because `push.url` from (d) points at `kitchen-push`; if (f) comes later, a paid order's
alert call fails quietly until it is deployed (the order itself is unaffected).

## (a) Apply the Paystack migration

`supabase/migrations/20261129120000_paystack_provider.sql`, through MCP `apply_migration`
(name `paystack_provider`) or the SQL editor. It only widens the provider checks to accept
`paystack`, so it is inert until (d). Checked read-only on 2026-11-30: production's function
text matches what it rewrites, so it applies.

Check (read-only):

```sql
select pg_get_constraintdef(oid) from pg_constraint where conname = 'payment_events_provider_check';
-- expect: CHECK ((provider = ANY (ARRAY['payfast'::text, 'paystack'::text])))
select proname, position('''paystack''' in pg_get_functiondef(oid)) > 0 as has_paystack
from pg_proc where proname in ('create_order','prepare_order_payment','begin_payment') and pronamespace = 'public'::regnamespace;
-- expect: three rows, all true
```

## (b) Deploy the `paystack` function, JWT verification off

```sh
supabase functions deploy paystack --project-ref iqxxmvitbuxlpncpjzkx --no-verify-jwt
```

`supabase/config.toml` already says `[functions.paystack] verify_jwt = false`; the flag makes
it explicit. Paystack cannot attach a Supabase JWT, so the function does its own checks
(Origin on `/checkout`, signature plus a verify call on `/webhook`). If the CLI refuses with a
privileges error (it did on 2026-11-29: wrong account), use MCP `deploy_edge_function` with
`verify_jwt: false` and BOTH files, `index.ts` and `verification.mjs`.

Check: `curl -s -X POST https://iqxxmvitbuxlpncpjzkx.supabase.co/functions/v1/paystack/webhook -d '{}'`
answers `{"error":"SERVER_CONFIGURATION"}` (no secret and no settings yet). Not a 401: if it
is, JWT verification is still on.

## (c) Christiaan sets `PAYSTACK_SECRET_KEY`

Supabase dashboard → project `iqxxmvitbuxlpncpjzkx` → Edge Functions → Secrets → add
`PAYSTACK_SECRET_KEY` = the **test** secret key from Paystack (Settings → API Keys & Webhooks,
Test mode, starts `sk_test_`). Christiaan only; it never goes in chat, the repo or the database.
The database holds only the NAME (`payments.secret_names`).

Check after (d): the forged-notification check in (i) answers `BAD_SIGNATURE`. That proves a
test key is set without anyone reading it (a live key would answer `SANDBOX_ONLY`, a missing
one `SERVER_CONFIGURATION`).

## Pause, immediately before (d)

```sql
insert into public.app_settings (key, value, description) values ('ordering.paused', 'true', 'Pause new online payments')
  on conflict (key) do update set value = 'true', updated_at = now();
```

Payments are still off at this point, so the pause changes nothing for the live site until (d)
makes it pay-first; from then on new orders are refused until it is lifted.

## (d) Apply `supabase/seed/settings.jimmys.sql`

Through MCP `execute_sql` (the whole file, once) or the SQL editor. It keeps the four n8n
webhooks, the review opt-out URL, the 20:00 review time and the timezone exactly as production
has them, and adds `phone.country_code`, `trading_hours`, `push.url`, the five `payments.*`
rows, `ordering.paused` (only if missing), a 5-minute `restaurant-direct-payment-expiry` job,
and renames the review job `jimmys-review-requests` to `restaurant-direct-review-requests` on
the same `0 18 * * *` schedule. Safe to run twice.

Check: run `supabase/verify.sql` (read-only); every row should be `ok = true`. And:

```sql
select key, value from public.app_settings where key like 'payments.%' or key in ('push.url','trading_hours','ordering.paused') order by key;
select jobname, schedule from cron.job order by jobname;
```

## (e) Apply `supabase/seed/menu.jimmys.sql`

Same way. It makes `menu_items` match `src/tenants/jimmys/config.ts`, which `create_order` and
`begin_payment` price from. This branch did not change the menu; applying it is still the way to
be sure production matches. Between (e) and (h), an order containing a changed item is refused
with "the menu has changed, refresh".

Check: `select count(*) from public.menu_items where available;` is about 40 or more, and
`npm run menu:sql` leaves the file unchanged (git shows no diff).

## (f) Deploy `kitchen-push` and set its VAPID secrets

```sh
supabase functions deploy kitchen-push --project-ref iqxxmvitbuxlpncpjzkx --no-verify-jwt
```

VAPID keys, generated on Christiaan's own machine (an operator tool, not a project dependency):

```sh
npx web-push generate-vapid-keys
```

Then, in the dashboard (Edge Functions → Secrets), Christiaan adds `VAPID_PUBLIC_KEY` (the
public key, base64url), `VAPID_PRIVATE_KEY` (the private key) and `VAPID_SUBJECT`
(`mailto:` plus an address Jimmy's is happy to give push services). Use new production keys,
not staging's.

Check: `curl -s https://iqxxmvitbuxlpncpjzkx.supabase.co/functions/v1/kitchen-push` returns
`{"publicKey":"..."}` equal to the public key just set.

## (g) Paystack dashboard, TEST mode

Paystack → Settings → API Keys & Webhooks, with the **Test** toggle on:

- **Test Webhook URL:** `https://iqxxmvitbuxlpncpjzkx.supabase.co/functions/v1/paystack/webhook`
  (the function takes the last path segment as the route; `webhook` and `checkout` are the only two).
- **Test Callback URL:** `https://jimmys-burger-bar.vercel.app/track`. Each checkout sends its own
  `callback_url` (`/track?ref=<order>&pay=return`), which overrides this; it is the fallback.
- Leave the IP whitelist empty: the function relies on the signature plus Paystack's verify API.
- Keep fees charged to the merchant (the default). If fees are passed to the customer the charged
  amount exceeds the order total and every payment fails verification (`AMOUNT_MISMATCH`).
- Do not delete the secret key: Paystack stops sending `x-paystack-signature` without it.

This replaces the staging webhook URL; staging stops receiving test events, which is intended.

## (h) Merge to master, straight after (d) and (e)

```sh
gh pr create --base master --head restaurant-direct/paystack-test --title "Paystack TEST mode on Jimmy's production"
gh pr merge <number> --merge
```

Vercel deploys master to `jimmys-burger-bar.vercel.app`. Check: the deployment is Ready
(Vercel dashboard), and the checkout button on `/order` reads "Pay R… with Paystack".

Then check nothing slipped through the gap (orders saved pay-first that never opened a checkout):

```sql
select o.order_no, o.created_at, o.payment_status from public.orders o
where o.payment_status <> 'not_required'
  and not exists (select 1 from public.payment_events e where e.order_id = o.id and e.kind = 'checkout');
-- expect: no rows. Any row is a guest who thinks they ordered: contact them.
```

Lift the pause only according to the decision at the top (`update public.app_settings set
value = 'false', updated_at = now() where key = 'ordering.paused';`, or the pause control on
the staff screen).

## (i) One test-card order, and a forged-notification check

The order fires the **real** n8n order webhook, so Jimmy's gets a real new-order message. Tell
them first, or do it while Christiaan is with them. Pick a collection time inside trading hours
(tomorrow is fine; `begin_payment` refuses a time outside hours).

1. On https://jimmys-burger-bar.vercel.app/order place a small collection order with Christiaan's
   own email, tap Pay. The Paystack page opens. Pay with Paystack's test card
   `4084 0840 8408 4081`, CVV `408`, any future expiry (from Paystack's Test Payments page).
2. Back on /track: "Waiting for payment confirmation", then "Payment received" within a minute.
   Note whether the URL kept `pay=return` after Paystack's redirect (not yet seen on a real run).
3. Read-only check:
   ```sql
   select order_no, total, payment_status, provider_payment_id, payment_review_required, status
   from public.orders where order_no = '<JB-...>';
   select e.kind, e.status, e.amount, e.provider from public.payment_events e join public.orders o on o.id = e.order_id where o.order_no = '<JB-...>';
   ```
   Expect `paid`, a numeric `provider_payment_id`, `false`, and two events (checkout, payment),
   provider `paystack`, amount equal to the total. The Paystack test dashboard shows the same
   amount in ZAR.
4. Kitchen screen `/admin/kitchen` shows the ticket. Then cancel it in /admin (it is a test).
5. Forged notification, which must change nothing:
   ```sh
   curl -s -X POST https://iqxxmvitbuxlpncpjzkx.supabase.co/functions/v1/paystack/webhook \
     -H 'Content-Type: application/json' -H "x-paystack-signature: $(printf '0%.0s' $(seq 128))" \
     -d '{"event":"charge.success","data":{"reference":"JB-1130-ABCDEF-0a1b2c3d","amount":100,"currency":"ZAR","status":"success"}}'
   ```
   Expect `{"error":"BAD_SIGNATURE"}`. Re-run the step 3 query on any pending order: unchanged.
6. Abandoned checkout: start a second order, close the Paystack page. /track shows "Not paid
   yet"; 30 minutes later it is "Order released, not paid" and never reached the kitchen.

## (j) Rollback, per step

Undo in reverse order. If (h) is rolled back, roll back (d) with it, or the old site will keep
creating pay-first orders it cannot take payment for.

| Step | Rollback |
|---|---|
| (a) migration | Usually leave it: inert without the `payments.*` settings. To remove it, run the reverse block below. It fails if any `paystack` payment event exists, which is correct: those records stay. |
| (b) function | `supabase functions delete paystack --project-ref iqxxmvitbuxlpncpjzkx`. Without settings it refuses everything anyway. |
| (c) secret | Dashboard → Edge Functions → Secrets → delete `PAYSTACK_SECRET_KEY`, or `supabase secrets unset PAYSTACK_SECRET_KEY --project-ref iqxxmvitbuxlpncpjzkx`. |
| (d) settings | Pause first (the SQL above), then **wait until no order is pending**: `select count(*) from public.orders where payment_status = 'pending';` reaches 0 within about 35 minutes (30-minute deadline plus the 5-minute expiry job). Keep the function, secret and webhook in place meanwhile, or a guest who pays in that window is charged and never recorded. Then `delete from public.app_settings where key in ('payments.provider','payments.mode','payments.restaurant','payments.site_url','payments.secret_names','push.url'); select cron.unschedule('restaurant-direct-payment-expiry');`. New orders go back to pay-on-collection. To also stop hours enforcement: `delete from public.app_settings where key = 'trading_hours';`. |
| (e) menu | Re-apply the seed from the commit production last matched: `git show <commit>:supabase/seed/menu.jimmys.sql`. This branch did not change it. |
| (f) kitchen-push | Remove `push.url` (in the (d) rollback), or `supabase functions delete kitchen-push --project-ref iqxxmvitbuxlpncpjzkx` and delete the three VAPID secrets. |
| (g) dashboard | Clear the Test Webhook URL (or point it back at staging). |
| (h) site | Do the (d) rollback's pause and wait first. Vercel → `jimmys-burger-bar` → Deployments → the previous production deployment → Instant Rollback. Then `git revert -m 1 <merge commit>` on master so the next push does not redeploy it. |
| (i) test order | Cancel it in /admin. Test money is not real; nothing to refund. |

Reverse of (a):

```sql
alter table public.payment_events drop constraint payment_events_provider_check;
alter table public.payment_events add constraint payment_events_provider_check check (provider = 'payfast');
alter table public.payment_events alter column provider set default 'payfast';
do $$
declare target record; f text; changed text;
begin
  for target in select * from (values
    ('public.create_order(text,text,text,text,text,text,text,text,timestamptz,numeric,boolean,jsonb)',
     'if coalesce(public.setting(''payments.provider''), '''') not in (''payfast'', ''paystack'') then',
     'if coalesce(public.setting(''payments.provider''), '''') <> ''payfast'' then'),
    ('public.prepare_order_payment()',
     'if public.setting(''payments.provider'') in (''payfast'', ''paystack'') then',
     'if public.setting(''payments.provider'') = ''payfast'' then'),
    ('public.begin_payment(text,text,text,text)',
     'if coalesce(public.setting(''payments.provider''), '''') not in (''payfast'', ''paystack'') then',
     'if public.setting(''payments.provider'') is distinct from ''payfast'' then')
  ) as t(signature, paystack, payfast) loop
    f := pg_get_functiondef(target.signature::regprocedure);
    changed := replace(f, target.paystack, target.payfast);
    if changed = f then raise exception 'not the Paystack version: %', target.signature; end if;
    execute changed;
  end loop;
end $$;
```
