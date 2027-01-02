# Reservation access PIN

Code: `features/reservation-access/`, table `reservation_access_grants` (`db/schema/reservation-access-grants.ts`). Customer policy is in the [checkout specification](../../../../apps/deskohub-workspace/docs/checkout-lifecycle.md#payment-and-fulfillment). Standalone operator access codes belong to the administration skill.

## Disclosure

- The confirmation email carries a protected access link, never the PIN.
- Only the `view-access-code` permission discloses the PIN: capability links, the access cookie the proxy sets when it exchanges one (see "Returning with a link cookie"), and the account linked to the reservation's customer. Submission sets no access cookie. A reservation's author booking for someone else sees the status page, not the PIN (see `checkout-pages.md`).
- From that day the access page resolves the PIN on every authorized request and shows it, with the exact reservation access start and end, including selected early setup, while the reservation is paid, locally confirmed, and live-confirmed in Dotypos.
- Igloohome can't cancel a PIN, so nothing discloses one before Prague midnight opening the day access starts (`getAccessCodeShownFrom`, over the held span, early setup included). The one gate is `makeReservationAccessReader`, which answers `upcoming` with `codeShownFrom` and doesn't resolve the PIN. Every customer read of a reservation's PIN goes through it: never read the grant's PIN for a customer elsewhere. The account and invited lists apply the same day rule (`isOpenOnCurrentWorkspaceDate`) before they ask it. Unlimited passes disclose only the current day's PIN.
- `upcoming` travels as an optional field on answers older clients already read: `upcoming` on the RPC's `unavailable` state, and `shownFrom` on the customer API's `CustomerAccessCodeUnavailable`. Released apps then show their "no PIN yet" screen.
- Never hide or clear an issued PIN by the application clock after that. Igloohome's programmed AlgoPIN bounds alone decide when the lock accepts it. Local bounds exist only for the opening day, issuance, customer explanation, and schedule-change recovery.
- Never tell anyone that cancelling stops a PIN.
- The signed access capability binds the reservation and locale, not a copied interval, so live Dotypos timing stays authoritative. Sign it with `RESERVATION_ACCESS_TOKEN_SECRET`, not the Pay-state keyring or provider credentials, and keep that secret for at least the longest future reservation lifetime.
- Never log, annotate, or return the PIN outside the authorized access response. It lives in the `sensitiveText` `access_code` column, so the query log censors it. The Igloohome PIN record ID in `provider_credential_id` is not a credential and stays visible in the query log; scan captured logs for the PIN values, not for `pin`. Operator views show grant metadata only.

An office invitation carries a signed, purpose-bound `invitationToken` for one invitee and order. On the access route the proxy exchanges it for an order-scoped HTTP-only invitation cookie and redirects to the clean URL. The invitee row must still hold its address for a link or cookie to grant access. A verified signed-in account can also access an invited order through its keyed email digest or the retained account or customer link. The invitee grant opens only the access view, with the booker's name and the shared reservation PIN. It grants no status, payment, invoice, or people access. The same paid, locally confirmed and live-confirmed checks apply before disclosing the PIN. For a whole-day office, the office access window is expressed as Prague days with the last day inclusive.

### Returning with a link cookie

- The access and invitation cookies carry the claims they always had, signed for 24 hours, so either side of a rollout reads the other's. The browser keeps them for 400 days (`keepForSeconds` on the RPC's `CapabilityCookie`; a website from before the field uses `maxAge`). The proxy drops all but the newest ten.
- For 24 hours a cookie stands on its own. After that it counts only while the booking runs. Open every link cookie through `openHeldReservationLink`, never directly, so all surfaces apply the same rule.
- The access page judges "runs" by the live Dotypos record. The status page, payment and invoice use `isBookingRunning`: paid, confirmed, not withdrawn, and the access grant's end, which follows a moved booking, still ahead. An unpaid booking has no grant, so its cookie counts for 24 hours.
- The invitee row is read on every request, so removing a guest ends their access whatever their cookie says.
- A visitor whose access ran out gets `invalid_link` with `reopenLink`, and the page asks them to open the emailed link again. A removed guest gets a plain `invalid_link`.
- A failed read of who is asking answers `lookup-failed`, never `invalid_link`. The website and the app keep an `upcoming` screen through such a failure and go on asking.

## Issuance

Paid fulfillment provisions an hourly Igloohome AlgoPIN before sending the access link; later requests reuse it. For the Retrofit Lock (OE1) linked to a Keypad (EK1), `IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID` must be the EK1 device ID.

- The grant records the exact span the reservation holds in Dotypos, with an early-setup meeting room's setup time included (`getDotyposReservationAccessTiming`), as its access start and access end. The access page shows these bounds.
- Only `features/reservation-access/backend/igloohome-access-window.ts` knows Igloohome's hours: it floors the start to the containing Prague hour, ceils the end to the next Prague hour boundary, and, for a still-active reservation first provisioned after its rounded start, opens from the current Prague hour. The window must span 1 to 672 hours. Keep the rounding and the clamp out of the recorded bounds.
- Reuse compares the Igloohome hours of the grant's span and the reservation's current span (`isSameIgloohomeAccessWindow`). A Dotypos timing change within the same hours reuses the PIN and records the new exact span (`rescheduleIssued`, conditional on the bounds the request compared), so the access page shows the moved start; grants recorded with rounded bounds before the exact-span change keep their PIN and take the exact span. A change to other hours atomically resets the known issued grant and issues a replacement; `ensure` resets an issued grant only while it still holds the bounds the request read (`replacingIssued`), so a request that raced an issuance or reschedule reuses the live PIN. Never turn a known move into ambiguous-provider reconciliation.
- Grant claim and issued-PIN load compare-and-set on both exact stored bounds. PIN reuse loads the bounds returned after conditional rescheduling, so a concurrent timing change cannot disclose another interval's PIN. Requests for the same exact interval share one claim even when their adapter-clamped provider starts straddle an hour boundary.
- Name the credential `Deskohub <grant-id>` (`makeReservationAccessName`), never with a reservation or customer identifier: Igloohome processes it in Singapore. `ensure` generates the grant ID and stores that name in `access_name` when it creates the grant, and claiming stores the name again before the request, so the stored name always matches the latest request or the one the first request will use. A reset to `pending` keeps the name, because a moved issued grant's replaced credential stays live. Grants that existed before the column were backfilled to `Deskohub <reservation-id>` and take the grant-ID name at their next request. A null name marks a grant that the previous deployment created during the rollout; `getReservationAccessName` shows `Deskohub <reservation-id>` for it, and the next claim by current code replaces it. If a previous deployment re-claims a grant that current code already named, it sends `Deskohub <reservation-id>` while the column keeps the grant-ID name, so for grants requested around the #780 release, recovery checks both names.
- Only production calls live Igloohome. Every other deployment uses the fixture service in `shared/backend/config/igloohome.config.ts`.

## Issued PINs

The lock can't cancel a PIN, and a grant holds only its latest one. `reservation_access_pins` (`db/schema/reservation-access-pins.ts`) keeps one row per PIN the provider issued, with its provider credential ID, access name and the whole hours the lock accepts it. It never holds the PIN itself.

- Whether a PIN still opens the door depends only on `valid_until`, never on the grant's state: a cancellation in Workspace leaves the grant `expired`, one in Dotypos leaves it `uncertain`, and the PIN works on in both. Staff confirming a removal changes only the grant.
- `retired_at` and `retirement_reason` say when and why Workspace stopped giving the booking the PIN. At most one row per grant is unretired, and only while the grant is `issued`.
- Every write that takes a grant out of `issued` calls `retireCurrentAccessPin` first, in the same transaction and with the grant's row locked. `markIssued` inserts the row, already retired when the grant stopped provisioning during the request.
- A request with an unknown outcome has no row, because its credential ID was never received; the grant's `uncertain` state stands for it.
- PINs replaced before the table existed left no trace. The migration recorded only the last one each grant still knew.
- The self-service data export lists every row's hours and retirement, never the provider credential ID or access name (`listIssuedPinsForReservations`).
- Two triggers on `reservation_access_grants` serve releases from before the table. `reservation_access_grants_record_pin` records what they do to a PIN, and `reservation_access_grants_copy_start` fills `reservation_starts_at`, the second copy of `access_starts_at`, which only `db/schema/migration-schema.ts` still declares. Drop the triggers, their functions, the column and its declaration together in a later release, once no such release can serve or be rolled back to.

## Provider outcomes

Grant states: `pending`, `provisioning`, `issued`, `expired`, `failed`, `uncertain`.

- Provider 400, 401, 403, 404, and 415 are definitive rejections and may leave a retryable `failed` grant.
- Timeouts, transport failures, 5xx, undocumented statuses, malformed successes, and failures persisting a success are ambiguous. Record `uncertain` and never issue a second credential automatically; Igloohome has no idempotency key or lookup by `accessName`.
- A `provisioning` claim older than `reservationAccessProvisioningStaleAfterMilliseconds` carries the same risk. A fresher claim is still in progress.

To recover an `uncertain` or stale `provisioning` grant, the operator uses the Igloohome app over Bluetooth at the lock, finds the grant's access name, shown in the reservation's administration detail and in `dhw`, removes it or verifies it's absent, and confirms that cleanup. Only then reset the grant conditionally and retry. Without confirmation, wait for the possible credential to expire. A `failed` grant retries through normal issuance and fulfillment.

## Restored reservations

Cancellation expires a live grant only after the operator confirmed its credential removed, or once its access ended, so an `expired` grant has no credential that can still open the door. A `pending` or `failed` grant carries no such proof: replacing an issued grant for new hours resets it to `pending` while the replaced credential stays live, and cancellation leaves both states as they are.

- Restoring a reservation that has ended leaves its grant as it is. For one that hasn't, `getRestoredReservationAccess` plans `issue` for an `expired` or missing grant and `uncertain` for every other state, which refuses the restore.
- `ReservationAccessService.prepareRestoredAccess` runs in the restore's finalize transaction. It locks the grant row (`lockForReservation`) before the reservation row is written, the order cancellation's claim uses. For `issue` it reopens the `expired` grant as `pending` (`reopenExpired`, conditional on `expired`; it keeps its access name and bounds, and issuance records the current ones) or creates a `pending` grant for the reservation's span (`createPending`).
- Prepare the grant in the finalize transaction, not in the issuance step, so a restore that committed before issuance ran leaves a `pending` grant, which the administration retry (`retry-failed`) and the request ledger's resume accept. An `expired` or missing grant on a confirmed reservation would have no recovery path.
- After the commit, `issueRestoredAccess` issues through `issueForReservation` and reports `issued` or `failed`; it never fails. A failure leaves `failed` (retry), `uncertain` or stale `provisioning` (operator reconciliation), or `pending` (retry). Restoring never resets fulfillment and never sends the confirmation email again.
