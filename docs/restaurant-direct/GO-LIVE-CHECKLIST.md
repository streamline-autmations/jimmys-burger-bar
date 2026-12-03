# Jimmy's go-live checklist (collection ordering)

Status as of 2026-11-29. Tick each item with the name of the person who completed or confirmed it and the date. Unticked items are outstanding or unverified. See [Launch readiness](LAUNCH-READINESS.md) for the order of work.

## 1. Information from Jimmy's

- [ ] Sign off each online dish and price in writing and identify anything to exclude.
- [ ] Confirm which extras are sold with each dish and at what price.
- [ ] Confirm ordering hours, closures and minimum collection notice.
- [ ] Supply POPIA privacy details for `/privacy` (legal name, information officer and data retention).
- [ ] Name the person who accepts orders on each shift and their backup.
- [ ] Supply the escalation phone number for a paid order waiting five minutes.
- [ ] Name who issues refunds and who can pause and resume ordering.
- [ ] Confirm the new-order email inbox and whether review-request emails are on during the pilot.
- [ ] Supply current Friday special posters and confirm the offers they advertise.
- [ ] Supply the floor layout and booking rules for the booking follow-ups.
- [ ] For later delivery, agree the zone, customer fees and rider cost. R39/R49 are draft fees only.

## 2. Accounts and secrets

- [ ] Get Paystack approval for Jimmy's merchant account and confirm live mode is available. Only test credentials exist as of 2026-11-29.
- [ ] Christiaan enters the Paystack test secret and VAPID secrets in the production Supabase dashboard. Verify using function behaviour and device alerts.
- [ ] Christiaan configures the Paystack test callback and webhook for production. Confirm their live equivalents during the live cutover.
- [ ] Set up individual staff logins for the owner, manager, till and chef. Decide two-factor authentication for the owner and manager.
- [ ] Confirm custom-domain status (unverified). If connecting it for this pilot, coordinate the checkout origin and callback with the release.
- [ ] After the separate live-key change is reviewed and deployed, Christiaan enters the live secret directly in the production Supabase dashboard.

## 3. Production database (approve each one, quiet window)

- [x] Apply and health-check the 12-migration batch from `harden_public_writes` through `payment_notification_emails` (Christiaan, 2026-11-29, reported. Production results and the exact batch roster are unverified here).
- [ ] Export `app_settings` and `staff` to CSV before the next write and keep both securely off the repo. No backup exists. Supabase Free has no backups and pauses after inactivity. Pro was recommended and declined by Christiaan. The accepted risk remains and the two CSVs cover only those tables.
- [ ] Review and get Christiaan's approval to apply `supabase/migrations/20261129120000_paystack_provider.sql`. It is unreviewed and unapplied. Verify provider support before moving on.
- [ ] Approve the production pause before applying settings. Keep ordering paused between controlled test windows and until the first live order window.
- [ ] Apply the reviewed `supabase/seed/settings.jimmys.sql` for test mode. It supplies `payments.*`, `trading_hours`, `phone.country_code` and `push.url`. Run `supabase/verify.sql` and confirm checks 21 and 26 now pass.
- [ ] Generate and review the seeds from Jimmy's signed-off menu, extras and hours. Apply `supabase/seed/menu.jimmys.sql` and deploy the matching site back to back in the same paused release window as the settings change.
- [ ] Check the production schema and settings after each approved change. Confirm the database fingerprint matches the final reviewed migration set.
- [ ] Verify the release is collection only and `delivery.zone` is absent. Delivery schema is already present in production.
- [ ] During live cutover, obtain separate approval for the reviewed production settings change to live mode. Verify the mode and checkout origin without exposing any credentials.

## 4. Code before release

- [ ] Review the Paystack test release. Verify the kitchen gate, collection-only checkout, signed-off extras display and server-side pricing before merging.
- [ ] Deploy `paystack` and `kitchen-push` to production. Neither function is deployed as of 2026-11-29. Confirm both endpoints behave as expected.
- [ ] Run `npm run check`, `npm test` and `npm run build`. Inspect the release at 1440px and 390px and confirm the order report and CSV export work.
- [ ] Coordinate the merge to `master` with the paused database cutover. A merge auto-deploys all Vercel projects to production. Check their deployment status and test checkout on the target site.
- [ ] Separately review the live-key change covering the function guard, tenant validation and live settings. The current function accepts test-mode secrets only. Schedule the live deployment after Paystack approval and the production test rehearsal.

## 5. Real-device testing

- [ ] On production, use Paystack test mode during a controlled window. Run a collection checkout on real iPhone and Android devices, including a slow connection. Verify the callback, payment confirmation from the webhook, matching total, one kitchen ticket, and that abandoned checkout does not reach the kitchen. Verify invalid notifications leave payment state unchanged.
- [ ] Install the guest app on real phones and verify the order-ready alert.
- [ ] Use the till PC and chef's phone together. Verify the chime, the same test ticket on both devices, acceptance with ETA, the lock-screen alert and the collection flow.
- [ ] Rehearse a Paystack test refund of a production test-mode order. Have the designated operator use the Paystack test dashboard, record the refund evidence through the approved service-role workflow with an owner or manager as reviewer, and reconcile the test order and report. Test-dashboard refund capability is unverified until rehearsed. Re-pause ordering after testing.

## 6. Hardware at Jimmy's

- [ ] Set up the kitchen screen in its own window on the till PC in Chrome or Edge and check speaker volume.
- [ ] Install the kitchen screen on the chef's phone and check the charger, ringer and lock-screen permissions.
- [ ] Check Wi-Fi at the till and verify that the phone can use mobile data as a fallback.

## 7. First live order (quiet hour, owner present)

- [ ] Confirm Paystack approval, the reviewed live release, live settings, webhook, callback and secret entry before unpausing.
- [ ] Christiaan pays for a small real collection order with a personal card. Check the live Paystack transaction, matching amount and reference, and “Payment received” on tracking.
- [ ] Hear the chime on both devices, accept with a collection time and move the ticket through preparing, ready and collected. Ring it up at the till with the order reference.
- [ ] Refund in the live Paystack dashboard, record it in the approved workflow and reconcile against Paystack, the report and the till.
- [ ] Test that pausing refuses new orders. Resume only after the owner signs off. If any step fails, pause and reconcile any transaction before retrying.
- [ ] Only after the live secret is installed and the first real order succeeds, share the production link on the Google profile, Instagram, Facebook or QR codes.

## 8. After launch (does not block it)

- [ ] Add Book a table entry points to the app and website (TaskHub `886f0cd9`).
- [ ] Add an occasion drop-down to the booking form (TaskHub `cd69fbdb`).
- [ ] Build the top-view table picker after Jimmy's supplies the floor layout and booking rules (TaskHub `9545e633`, `c96c6bde`).
- [ ] Review each booking feature's own migration and get Christiaan's approval before applying each to production.
- [ ] Keep delivery off until the zone, fees and rider cost are approved and the rider-gate fix is verified through delivery completion.
- [ ] Build and publish the Android app with PWABuilder after the domain is ready.
- [ ] Set up Search Console and request indexing after link release.
- [ ] Agree the broader WhatsApp and email notification plan.
- [ ] Replace AI menu photos with real food photos.
- [ ] Add featured deals when the advertised offer and cart pricing match.
