# Jimmy's Burger Bar online ordering go-live context

Status baseline is Christiaan's 2026-11-29 handoff. Production state is reported and unverified against the live dashboards and database in this documentation pass. Use [Launch readiness](LAUNCH-READINESS.md) to sequence the remaining work and [the checklist](GO-LIVE-CHECKLIST.md) to record the name and date for each completed item.

> **2026-12-02:** the "unapplied" and "no Edge Functions" statements below are out of date. See the
> status note at the top of [Launch readiness](LAUNCH-READINESS.md).

## Who and what

- Jimmy's Burger Bar is a trading restaurant at 57 Loch Street, Meyerton, Gauteng. Christiaan from Streamline Automations runs its Restaurant Direct pilot. The pilot takes direct online orders for collection.
- Guests order from the website or installed app and track the order at `/track`. Staff use `/admin` for orders, bookings and reports and `/admin/kitchen` for incoming tickets, chimes and collection ETAs. The code supports guest order-ready alerts and staff lock-screen alerts.
- The site already faces customers. Keep the production ordering link out of Google profile updates, Instagram, other public posts and QR codes until the live secret is in and the first real order is complete.

## Production only

- Supabase project `iqxxmvitbuxlpncpjzkx` and Vercel project `jimmys-burger-bar` serve the release. Internal verification URL is `https://jimmys-burger-bar.vercel.app`. The connection status of `jimmysburgerbar.co.za` is unverified.
- Merging to `master` auto-deploys all Vercel projects to production. The local `origin/master` ref already contains collection-ordering code with payments off. The working branch contains the Paystack test release, which targets collection only.
- Historical record. The former staging project `cagcpwlzqpolojpgewtw` is abandoned, and Payfast was replaced by Paystack. All remaining rollout work and tests target production.

## Database and release status

- Christiaan reports that the 12-migration batch from `harden_public_writes` through `payment_notification_emails` was applied and health-checked on 2026-11-29. The exact applied roster and health-check output are unverified. The delivery schema is reported present.
- `supabase/migrations/20261129120000_paystack_provider.sql` is unreviewed and unapplied. Production still lacks `payments.*`, `trading_hours`, `phone.country_code` and `push.url`. The source of `supabase/verify.sql` confirms checks 21 and 26 validate the country code and hours. They are reported failing until `supabase/seed/settings.jimmys.sql` is applied.
- The production menu seed and extras display are pending. Jimmy's signs off dishes, prices, eligible extras, hours and collection notice before the matching release. Apply the menu seed and deploy the site back to back while ordering is paused. Applying payment settings makes new orders pay-first, so the pause also covers the gap before the matching site deployment.
- Production has no Edge Functions deployed. Deploy `paystack` and `kitchen-push`. Christiaan enters the Paystack and VAPID secrets directly in the Supabase dashboard. Confirm payment by verified webhook and reconcile it with tracking, the kitchen ticket and the report.
- The account is awaiting Paystack approval and only test credentials exist. The repo confirms that the function rejects any key outside test mode, and tenant and database settings must agree with the function. A separate reviewed live-key change and Christiaan's dashboard entry of the live secret are required before the first real order.
- Supabase Free has no backups and pauses after inactivity. Christiaan declined the recommended Pro upgrade and accepted the risk. Before the next write, export `app_settings` and `staff` as CSV and keep them securely off-repo. The export is a partial safety copy. Confirm the project is awake and healthy before the launch window.
- Delivery stays off for the collection pilot, with no `delivery.zone` setting. Later launch needs an agreed zone, approved fees (R39/R49 are draft figures), rider cost and the rider-gate fix. Verify the gate through completion of a delivery before enabling it.

## Operating rules and follow-ups

- Christiaan approves each production database change individually before it is applied, in a quiet window with a check after each change. Christiaan alone enters payment secrets. Keep secret values out of chat, docs and the repo.
- Use prices, hours, dishes and reviews supplied by Jimmy's. The checklist lists the outstanding restaurant inputs, including the POPIA details, staffing and communications decisions needed for the pilot.
- Keep ordering paused between controlled Paystack test windows. Existing bookmarks can still reach the site. Coordinate test tickets and notifications with staff and rehearse the refund using Paystack test mode on production.
- TaskHub tracks Book a table entry points on the app and website, an occasion drop-down, and a top-view table picker. The picker needs Jimmy's floor layout and booking rules. Each feature adds a booking migration that needs its own review and Christiaan's explicit approval before production.
