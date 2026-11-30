# Collection payments

## Paystack on Jimmy's production project, TEST keys only (2026-11-30)

Jimmy's takes online payment through **Paystack** (decided 2026-11-29). Staging was
abandoned the same day, so the Paystack code now targets Jimmy's **production** project
`iqxxmvitbuxlpncpjzkx`. Paystack has not approved the account, so it runs on **test keys
only**: test cards, no real money. Payfast is unchanged in the repo and still targets staging.
The production steps, in order, with rollback: [`PAYSTACK-ROLLOUT.md`](PAYSTACK-ROLLOUT.md).

**While it runs on test keys, the production link must not be shared** (Google profile,
Instagram, QR codes): a test card would put a "paid" order on the kitchen screen for food
nobody paid for.

- **Function** `supabase/functions/paystack/` (`index.ts`, pure checks in `verification.mjs`),
  JWT verification off (`supabase/config.toml`). Before anything else it refuses any project
  but `iqxxmvitbuxlpncpjzkx` (`PRODUCTION_ONLY`, `checkProject`) and any secret key not
  starting `sk_test_` (`SANDBOX_ONLY`, `checkKey`). Settings must say provider `paystack`, mode
  `sandbox`, restaurant `jimmys`, or it answers `PAYMENTS_DISABLED`. The key is the Edge
  Function secret named by `payments.secret_names` (`{"secret_key":"PAYSTACK_SECRET_KEY"}`);
  the tenant file holds that NAME only (`paystackSecretNames`), never the key.
- **Tenant:** `supabase/tenants/jimmys.json` has `payments` (paystack, sandbox,
  `https://jimmys-burger-bar.vercel.app`), `paystackSecretNames` and `pushUrl`; the four n8n
  webhooks are unchanged. `src/tenants/jimmys/config.ts` has `ordering.payment: 'paystack'`
  and `fulfilment: ['collection']`: `begin_payment` refuses anything but collection
  (`PAYMENT_COLLECTION_ONLY`), and there is no delivery preview or table payment on production.
- **`POST /functions/v1/paystack/checkout`**: body `{restaurant, reference, contact}`, never an
  amount. The Origin must equal `payments.site_url`. A reference not in the site's order-number
  shape is refused (`BAD_REFERENCE`): the webhook could never match its charge back. `begin_payment` re-checks the order, hours
  and menu prices and returns the stored total. The function calls Paystack
  `transaction/initialize` with that total in cents (a string, `ZAR`), the per-attempt reference,
  `callback_url` `/track?ref=<ref>&pay=return` and `metadata` `{order_reference, cancel_action:
  /track?ref=<ref>&pay=cancelled}`, and accepts only an `https://*.paystack.com` authorization URL.
  It returns `{ action, method: "GET", fields: {}, expires_at }`; with no fields,
  `submitHostedForm` (`src/lib/payment.ts`) does `location.assign(action)`.
- **Return to /track** is navigation only, never proof. `pay=return` shows "Waiting for payment
  confirmation" until the database says `paid`; Paystack's own `trxref`/`reference` query
  parameters are ignored.
- **`POST /functions/v1/paystack/webhook`**: 16 KiB bound; `x-paystack-signature` checked as
  hex HMAC-SHA512 of the raw bytes with the secret key, constant-time, before parsing. Only
  `charge.success` is acted on; other events, and signed events whose reference is not one of
  ours, get 200 `ignored`. The event's own amount is never used: the function calls
  `GET /transaction/verify/<reference>`, which must return status `success`, a positive numeric
  `id`, our `metadata.order_reference`, currency `ZAR` and exactly the order's **stored**
  `orders.total` in cents. Then `mark_order_paid(order, id, 'COMPLETE', total)`, which checks
  the amount against `orders.total` again. A replayed event is `duplicate`. 200 only after the
  RPC commits; database, network, Paystack 5xx and 429 give 503 so Paystack retries. Refusals
  give 400 with a code.
- **Failed or abandoned payments.** Paystack sends no event we act on, so the order stays
  `pending` and the guest can tap Pay again from /track (a new Paystack transaction). After 30
  minutes `expire_pending_payments` (5-minute cron, from the settings file) releases it as
  `expired`/`cancelled`. A payment that lands after that is recorded as paid, kept cancelled
  and flagged `payment_review_required` for a refund; it never reaches the kitchen.
- **Reference decision.** Paystack refuses a reused reference, but a repeated checkout must
  return the same order reference and deadline. Each checkout opens a new Paystack transaction
  under `<order>-<8 hex>`. The webhook maps it back only through the exact order-number shape
  (`[A-Z]{2,3}-MMDD-` plus six of the reference alphabet, then `-` and 8 lower-case hex), so a
  crafted reference cannot resolve to another order, and verify must then confirm the metadata
  and amount. Cost: a guest who opens two sessions can pay twice; the second is recorded and
  sets `payment_review_required` (refund), never a second ticket.
- **Database** `20261129120000_paystack_provider.sql` lets `payments.provider` be `paystack` in
  `create_order`, `prepare_order_payment`, `begin_payment` and the `payment_events` constraint.
  Not applied to production yet; checked read-only on 2026-11-30 that production's function
  text matches what it rewrites, so it will apply.
- **Docs** read 2026-11-30 through Context7 (`/websites/paystack`; paystack.com refuses
  automated fetches): initialize amount in the currency subunit (ZAR cents, R1.00 minimum),
  `callback_url` overrides the dashboard value, `metadata.cancel_action`, references limited to
  `-`, `.`, `=` and alphanumerics, `x-paystack-signature` = HMAC-SHA512 of the raw body with the
  secret key, verify via `GET /transaction/verify/:reference` with `data.status`. Paystack also
  documents a newer `Paystack-Signature` header (`t=`, `v1=`, a `whsec_` signing secret, 300 s
  window). It is not used here. `x-paystack-signature` keeps coming while the account has a
  secret key, so **do not delete the secret key in the dashboard**.

### Going live (real money) needs a separate reviewed change

A live key (`sk_live_...`) is refused today, deliberately, in three places: `checkKey`
(`SANDBOX_ONLY`), the function's fixed `mode = 'sandbox'` against `payments.mode`, and
`validateTenant` (a Paystack tenant must be `sandbox`). Putting a live key in the secret
does not take money; every checkout and webhook answers `SANDBOX_ONLY`. Going live is a
reviewed pull request that: accepts `sk_live_` only when `payments.mode` is `live`; changes
the tenant to `"mode": "live"` and regenerates/applies the settings file; sets the **Live**
webhook URL in the Paystack dashboard; swaps the secret; moves `siteUrl` to the real domain
once `jimmysburgerbar.co.za` is connected; and ends with one real low-value order refunded in
the dashboard and recorded with `record_payment_refund`. Only after that is the link shared.

**Still NOT proven / known limits:**
- A real Paystack test payment on production (step (i) of the rollout).
- Fees must stay on the merchant (Paystack's default). If the dashboard is set to pass fees to
  the customer, the charged amount exceeds the order total, verify fails with
  `AMOUNT_MISMATCH` and a paid order never reaches the kitchen. Not checked in the dashboard.
- `payment_transactions` keys transaction ids without a provider. Production has never run
  Payfast, so no clash there; fix before running both providers on one project.
- No refund via the Paystack API; refunds are dashboard plus `record_payment_refund`.
- Kitchen push and guest alerts are provider-neutral (they fire on `paid_at`) but have not
  been tested with Paystack.
- The `jimmys-staging` tenant still says Paystack, but the function now refuses staging.
- After (h) the public URL takes Paystack test cards from anyone: a "paid" ticket with no
  money. Whether ordering stays paused until the live key is Christiaan's decision
  (PAYSTACK-ROLLOUT.md, top).
- A payment confirmed in time can still be marked late: if the first webhook delivery fails
  (503) and Paystack's retry (hourly in test mode) arrives after the 30-minute deadline,
  `mark_order_paid` records it as paid but cancelled and flagged for review, because it uses
  the time it is called, not Paystack's `paid_at`. Fixing that is a database change.
- Paying from /track after looking an order up by **phone** fails with "look this order up with
  the email address" (`begin_payment` matches the email only). Same as with Payfast.

**Staging status, 2026-11-17.** Applied to the staging project `cagcpwlzqpolojpgewtw` only:
all five migrations, `settings.jimmys-staging.sql`, `menu.jimmys-staging.sql`, and the
`payfast` function (version 4). The site is at https://jimmys-staging.vercel.app (noindex).
It does not deploy on push: redeploy the branch to the `jimmys-staging` Vercel project by hand.
Nothing here has touched production. PHASE0 section 4 governs architecture.

**Update 2026-11-17, 09:49 SAST:** a full sandbox payment now completes. Order
`JB-1117-VEJS26` (R90) was paid on the Payfast sandbox page and its notification was recorded
COMPLETE (pf id 3523673) 2 s later; tracking showed "Payment received". The paragraph below
is the earlier state.

Proven on staging: order saved, signed checkout fields issued, hand-off to the Payfast
sandbox, and every refusal (closed hours, sold out, paused, tampered price, repeated
submit, forged notification). **Not yet proven: a real Payfast notification.** The sandbox
refused the hand-off because the stored `PAYFAST_MERCHANT_ID` is not an 8-digit ID. The
paid, failed and late-payment paths were exercised by calling `mark_order_paid` in SQL,
which is the database half only. Until a sandbox payment completes, the notification
source check (sender address is one Payfast's hosts resolve to) is untested against a
real sender.

Found by running on the real runtime, fixed in this branch: `Buffer` is not a global in
the Edge runtime, so every notification crashed with a 503 (Node tests could not see it);
the gateway sends `x-forwarded-for` as "sender, sender, edge", so the single-address check
refused everyone; `~` was not escaped and notification values were trimmed in the
signature string (Codex review, `B3-review.md`).

One Edge Function `payfast`, gateway JWT verification off (`supabase/config.toml`).
It refuses all projects except `cagcpwlzqpolojpgewtw` and all modes except sandbox.
Its checkout and ITN handlers supply their own authentication/verification.

`POST /functions/v1/payfast/checkout` (the brief's create-payment endpoint)
accepts JSON `{ "restaurant": "jimmys-staging", "reference": "JB-MMDD-XXXXXX",
"contact": "guest@example.com" }`. First save through existing `create_order`, using
its browser-generated reference and unchanged reference+email retry contract.
Contact is the order email. Never send an amount. Origin must match the server's
`payments.site_url`. OPTIONS supports that exact origin only.
Response: `{ action, method: "POST", fields, expires_at }`. Submit every field, in
returned order, to action using a hosted HTML form. The Payfast-required merchant key
is a checkout form field; passphrase and service role key never leave the server.
Never log form fields. The return/cancel URL is `/track`; the later UI must preserve
reference/contact locally. Browser redirects do not acknowledge payment.
Repeated checkout returns the same reference and deadline; a single checkout event
records the pending attempt. Per PHASE0, no separate attempts table is introduced.

`POST /functions/v1/payfast/itn` accepts Payfast form-urlencoded fields, max 16 KiB.
Checks all posted fields in original order (including empty fields) in the signature,
with the env passphrase, constant-time comparison and PHP URL encoding. Duplicate
keys are refused. Source must match IPv4 addresses resolved from the four Payfast
domains. Merchant ID, stored reference and exact cents must match. Transaction ID
must be numeric, status COMPLETE or CANCELLED. A TLS POST of the unsigned parameter
string to the sandbox validation URL must return exactly VALID. Only then can the
service-role RPC record the event and change payment truth atomically.

Documentation retrieved 2026-11-16 from the current JavaScript-backed documentation:
[signature](https://developers.payfast.co.za/docs#step_2_signature),
[ITN checks, payload and responses](https://developers.payfast.co.za/docs#step_4_confirm_payment).
That ITN section covers each signature, valid source/domain, amount and server validation
check. Exact amount equality is intentionally stricter than its one-cent tolerance example.
The server validation endpoint is `https://sandbox.payfast.co.za/eng/query/validate`.

Responses use `{error: CODE}`: BAD_SIGNATURE, BAD_SOURCE, BAD_MERCHANT, BAD_REFERENCE,
AMOUNT_MISMATCH, INVALID_AMOUNT, INVALID_STATUS, INVALID_PAYLOAD, BAD_ORIGIN,
PAYMENTS_DISABLED, PAYMENT_TENANT_MODE, PAYMENT_NOT_FOUND, PAYMENT_NOT_PENDING,
PAYMENT_COLLECTION_ONLY, PAYMENT_HOURS_UNCONFIGURED, PAYMENT_TIME_REQUIRED,
PAYMENT_CLOSED, PAYMENT_UNAVAILABLE, ORDERING_PAUSED, SERVER_CONFIGURATION,
STAGING_ONLY, SANDBOX_ONLY, SERVER_VALIDATION_FAILED. Validation failures return 400
(origin failures 403), wrong method 405, unknown route 404. Transient DB/network
failures return 503 TEMPORARY_FAILURE so Payfast can retry. ITNs return 200 only
after committed recording, including duplicate acknowledgements. No secret/error
objects are logged or returned.

Payment states: not_required (default), pending, paid, failed, expired, refund_pending,
refunded. Fulfilment states stay unchanged. pending expires in 30 minutes; a five-minute
cron is generated only for the staging payment tenant. COMPLETE after expiry,
cancellation or failure records paid but cancelled and payment_review_required. It
never emits a kitchen notification. Repeated or out-of-order notifications cannot
downgrade success. A different paid transaction on an already paid order is recorded
and flagged for reconciliation without a second ticket. Transaction ownership is unique
across orders, event statuses are deduplicated, and writes take an order lock.

`ordering.paused = true` refuses new payment creation and new payment-enabled orders.
It permits settlement of an already issued checkout. Do not disable payments.provider
to pause the shop. The server requires trading_hours to be configured when enabled.
Existing price/item validation stays in create_order and checkout rechecks availability.
The active/today staff queries and Today counts filter paid/not_required only when
ordering.payment is payfast. A server trigger blocks fulfilment of unpaid orders,
even if a client bypasses the queue. Realtime only signals a re-read; polling stays.
Flag-off queries never name new columns, allowing the existing production schema.

Staff-only `collection_commission_report()` returns completed collection orders:
reference, restaurant-local month, food_subtotal, delivery (zero), confirmed refunds,
payment/fulfilment state and commission_base. Base is food total less confirmed
refunds, floored at zero. Cancelled orders are excluded and fully refunded rows have
zero base. No rate, minimum invoice or VAT adjustment is assumed. This is reconciliation
input pending commercial approval, not an approved invoice calculation.

`record_payment_refund(reference, refund_id, amount, confirmed, reviewer)` is service-role
only, records evidence of a dashboard refund and never sends money. Reviewer must be
an owner/manager. Pending/confirmed events preserve partial amounts, actor and time;
retries are no-ops, changed amounts are refused, sums cannot exceed the order total.
No UI or automatic refund API is provided.

Sender address rule (measured on staging 2026-11-17 with spoofed requests): the gateway
discards a client-supplied `x-forwarded-for` and sends "sender, sender, edge"; Cloudflare
sets `cf-connecting-ip` and rejects requests that supply one. The function trusts the
first forwarded address only when it equals `cf-connecting-ip`. Anything else, a missing
header or a DNS failure fails closed. Re-measure before reusing this on another host.

Still to do on staging: correct the merchant ID secret, complete one sandbox payment and
read its notification in the function logs, create two staff logins, rehearse
payment/expiry/refund on two devices. Staging webhooks and review emails are off. Do not
change n8n. Never apply 20260915130000_harden_public_writes.sql or settings.jimmys.sql to
production under this task. No live enablement or production deploy is authorised.

Local verification: `npm run check`, `npm test` (111 tests), `npm run build`,
`npm run db:fingerprint`, and `deno check supabase/functions/payfast/index.ts`.
Payment tests cover paid once, duplicate/out-of-order ITNs, changed totals, expiry,
explicit cancellation, provider-ID reuse, repeated checkout, pause (including settings
regeneration), partial/full refunds, access controls and flag-off compatibility without
the gated migration. Fixture tests cover signature/encoding/order, source, merchant,
reference, exact amount and server confirmation failures. Home, menu, cart, checkout,
return and tracking were checked on staging at 1440, 768 and 390 pixels on 2026-11-17.
