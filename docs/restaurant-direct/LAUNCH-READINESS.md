# Jimmy's collection ordering launch readiness

> **Status read from production on 2026-12-02 (read-only checks by Claude).** Several rows below are
> further along than the table says:
> - Applied migrations include `paystack_provider` (2026-11-30) and `booking_occasion` (2026-12-01).
> - `payments.*`, `trading_hours`, `phone.country_code` and `push.url` are set; `delivery.zone` is not.
> - Edge Functions `paystack` and `kitchen-push` are deployed (version 3 each).
> - Book a table entry points and the occasion drop-down are merged (PR #20).
> - Jimmy's floor layout and booking rules are confirmed (`FLOOR-PLAN.md`). The table picker is
>   live (2026-12-03): migration `20261202120000_booking_tables.sql` and the `booking.floor` setting
>   are applied, `verify.sql` passed every check, and PR #21 is merged and deployed.
>
> Not re-checked: Paystack approval, secrets, devices and staff.

As of 2026-11-29, real Paystack orders are blocked. Paystack has yet to approve the account, only test credentials exist, and the code rejects live credentials. The table lists outstanding work in priority order. Paystack approval and restaurant sign-off can run alongside preparation for the test rollout.

“Yes” means a requirement for the first real order or its controlled acceptance. “No” covers independent follow-ups and link publication. Christiaan approves every production database write individually and enters all payment secrets himself. Use the [go-live checklist](GO-LIVE-CHECKLIST.md) to record names and dates.

| Item | Blocks real orders? | Who owns it | How we know it is done |
| --- | --- | --- | --- |
| Get Paystack merchant approval | Yes | Christiaan | Paystack dashboard confirms that Jimmy's account is approved for live payments and live credentials are available. |
| Confirm the menu, extras, ordering hours and collection notice | Yes | Jimmy's | Written approval covers available dishes, prices, extras per dish, closures and minimum notice. The approved values match the storefront and seed inputs. |
| Confirm privacy, shift coverage, escalation and communications | Yes | Jimmy's | Signed-off POPIA details appear on `/privacy`. Each shift has a named order taker and backup, a five-minute escalation number, refund and pause owners, a new-order inbox and a review-email decision. |
| Make the CSV safety copy before the next database write | Yes | Christiaan | Readable `app_settings` and `staff` CSVs are stored securely off-repo. The production project is awake and reachable. |
| Review and apply the Paystack provider migration | Yes | Claude session | Christiaan approves `20261129120000_paystack_provider.sql` individually. Read-only inspection confirms the constraint and the three payment functions accept Paystack, as described in the [test rollout migration check](PAYSTACK-ROLLOUT.md#a-apply-the-paystack-migration). |
| Review the production test release | Yes | Claude session | `npm run check`, `npm test` and `npm run build` pass. Review the kitchen gate, collection-only checkout, extras pricing and display, and order report export. Inspect the UI at 1440px and 390px. |
| Deploy `paystack` and `kitchen-push` | Yes | Claude session | `supabase functions list --project-ref iqxxmvitbuxlpncpjzkx` shows both deployed. The provider webhook reaches the function and the push endpoint serves its configured public key after setup. |
| Set up production for Paystack test mode and device alerts | Yes | Christiaan | Christiaan enters the Paystack test and VAPID secrets in Supabase and sets the test webhook and callback in Paystack. Function responses and device alerts confirm the setup without revealing credentials. |
| Pause ordering and apply the test settings | Yes | Christiaan | Christiaan approves each write. The pause is in effect once pay-first settings are applied. `supabase/verify.sql` passes, including 21 and 26. Confirm `payments.*`, `trading_hours`, `phone.country_code` and `push.url`, verify the expected schema, and confirm `delivery.zone` is absent. |
| Apply the signed-off menu seed and deploy the matching release | Yes | Claude session | Apply `supabase/seed/menu.jimmys.sql` with Christiaan's approval and merge to `master` back to back during the paused window. All affected Vercel production deployments are Ready. The production app offers collection only, shows approved extras, and checkout totals match the signed-off menu. |
| Prepare staff accounts, till PC and chef's phone | Yes | Jimmy's | Named logins work with the intended roles. The owner and manager have a two-factor decision. The till and chef's phone can open the kitchen screen, with audible chimes and working Wi-Fi or mobile fallback. |
| Rehearse checkout, kitchen handling and notifications in test mode on production | Yes | Christiaan | Real iPhone and Android checkout passes, including on a slow connection. A verified webhook produces one paid test ticket and matching tracking, ETA, inbox and device signals. Invalid or abandoned payments produce no paid ticket. Test the guest app and its ready alert. Confirm the review-email setting and pause again after the test window. |
| Rehearse a Paystack test refund on production | Yes | Christiaan | The designated operator completes a refund on the production order's Paystack test transaction. Use the approved service-role workflow with an owner or manager as reviewer. Match the refund reference and amount to the order, report and export. Test-dashboard refund capability is unverified until rehearsed. |
| Review and deploy live-key support | Yes | Claude session | A separate reviewed PR covers the key/mode guard, tenant validation and generated live settings. Tests cover mode mismatches. Deploy to production while ordering is paused and obtain individual approval for each database change. |
| Enable live Paystack credentials, callback and webhook | Yes | Christiaan | Christiaan enters the live secret in the production dashboard and confirms live mode and the trusted origin, callback and webhook. The approved live function and settings are deployed and the first order proves the live path. |
| Complete the first real order and owner sign-off | Yes | Christiaan | One live ZAR transaction matches the order reference and amount, reaches the kitchen, completes collection, and is refunded and reconciled. Pause and resume are demonstrated with the owner present. |
| Release the ordering link | No | Christiaan | With the live secret installed and the first real order signed off, share on the Google profile, Instagram, Facebook and QR codes. |
| Get current Friday posters | No | Jimmy's | Jimmy's supplies current artwork and confirms the offers. Only current, confirmed promotions are displayed for the pilot. |
| Supply the floor layout and booking rules | No | Jimmy's | The owner provides a top-view layout with tables and their capacities, plus agreed booking rules. TaskHub `9545e633`. |
| Add Book a table entry points to the app and website | No | Claude session | Both entry points reach the booking form. Review the feature's booking migration and obtain individual approval before applying it. TaskHub `886f0cd9`. |
| Add an occasion drop-down to bookings | No | Claude session | The selection persists and appears in the staff booking view. Review its migration and obtain individual approval before applying it. TaskHub `cd69fbdb`. |
| Add a top-view table picker | No | Claude session | The picker matches the approved floor layout and enforces Jimmy's booking rules. Review its migration and obtain individual approval before applying it. TaskHub `c96c6bde`. |
| Agree delivery terms and fix the rider gate before enabling delivery | No | Christiaan | Jimmy's approves the zone, fees (R39/R49 are draft) and rider cost. A delivery can complete with the agreed rider workflow before `delivery.zone` is enabled for customers. |
| Revisit the recommended Supabase Pro upgrade if Christiaan chooses | No | Christiaan | Declined. If reconsidered, the dashboard confirms Pro and backup availability. The Free-plan risk remains accepted for launch. |
| Confirm the custom domain and prepare discoverability | No | Christiaan | Domain connection is unverified. Verify the domain when connected, coordinate any checkout origin change, then verify Search Console and request indexing after link release. |
| Package and publish the Android app | No | Claude session | After the domain is ready, the PWABuilder package and verified app links work and the app is published. |
| Agree the broader WhatsApp and email notification plan | No | Jimmy's | Jimmy's approves which messages use each channel. |
| Replace AI menu photos and add featured deals | No | Jimmy's | Approved real photos are published, and any featured deal matches the price the cart charges. |

## First live order day

1. Pick a quiet hour with the owner present. Keep ordering paused and hold public link distribution. Confirm merchant approval, the reviewed live release and settings, the live secret entry, and the Paystack live webhook and callback. Check the till, chef's phone and responsible staff.
2. Unpause for the controlled run. Christiaan places a small real collection order with a personal card. Match the live Paystack transaction amount and reference to the order. Confirm tracking shows “Payment received” after the verified webhook and the kitchen sees one ticket.
3. Accept the ticket with an ETA, check tracking as it moves through preparing, ready and collected, and ring it up at the till using the same order reference.
4. Refund in the live Paystack dashboard, record the refund through the approved production workflow and reconcile Paystack, the order report and the till. If any step fails, pause, identify any charge before retrying and hold link distribution.
5. Verify the pause refuses a new order. With the owner's sign-off, resume collection ordering and only then share the production link.
