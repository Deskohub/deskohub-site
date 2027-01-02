# Checkout lifecycle

Business policy for holds, payment, recovery, refunds, and fulfillment is in the [checkout specification](../../../../apps/deskohub-workspace/docs/checkout-lifecycle.md). Price affirmation is in [pricing.md](pricing.md).

Changes to Fio QR settlement, or to entry-pack payment, fulfillment or reconciliation: run the TLA+ check in the `verify-pass-and-qr-settlement` skill.

## Contents

- [Where things live](#where-things-live)
- [Data ownership and PII](#data-ownership-and-pii)
- [Reservation orders](#reservation-orders)
- [State machines](#state-machines)
- [Checkout session and attempt keys](#checkout-session-and-attempt-keys)
- [Supersession](#supersession)
- [Agent bookings](#agent-bookings)
- [Review account sandbox](#review-account-sandbox)
- [Payment providers](#payment-providers)
- [Hold cleanup](#hold-cleanup)
  - [Unconfirmed hold creations](#unconfirmed-hold-creations)
- [Late payment recovery](#late-payment-recovery)
- [Refunds](#refunds)
- [Administrator restore](#administrator-restore)
- [Fulfillment](#fulfillment)

## Where things live

Paths are under `apps/deskohub-workspace/`.

| Concern | Code |
| --- | --- |
| Tables, columns, and check constraints | `db/schema/*.ts` |
| Reservation submission | `features/reservation/backend/reservation-booking.service.ts`, Server Action bridge `features/reservation/actions/prepare-pay-state.ts` |
| Pay submit | `features/reservation/actions/submit-reservation.ts`, `features/checkout/backend/checkout/checkout.service.ts` |
| Payable checkout (open a Pay state, confirm its order is payable, reconfirm before payment) | `features/checkout/backend/checkout/payable-checkout.service.ts` (`PayableCheckout`) |
| Replacement occupancy exclusion (a supersedable current hold) | `features/reservation/backend/workspace-availability-loader.ts`, rule `features/reservation/backend/reservation-supersession.ts` |
| Lookup keys | `features/checkout/backend/checkout/checkout-lookup-keys.server.ts` |
| Status page | `features/checkout/backend/checkout/checkout-status.service.ts` |
| Nexi webhook | `apps/deskohub-workspace-api/src/webhooks/payment-webhook-routes.ts`, `features/checkout/backend/payment/nexi-webhook.service.ts` |
| Finalization from status and cleanup | `features/checkout/backend/payment/provider-payment-finalization.service.ts` |
| Late payment | `features/checkout/backend/payment/late-payment-*.ts`, queue `app/api/queues/workspace/late-payment-recovery`; 15-minute sweep `late-payment-reconciliation.ts` behind `apps/deskohub-workspace-api/src/late-payments-route.ts` |
| Refund reconciliation | `features/checkout/backend/payment/payment-refund.service.ts`, scheduler route `apps/deskohub-workspace-api/src/payment-refunds-route.ts` |
| Hold cleanup | `features/checkout/backend/holds/`, queue `app/api/queues/workspace/reservation-hold-cleanup`, daily scheduler route `apps/deskohub-workspace-api/src/reservation-hold-cleanup-routes.ts` |
| Unpaid hold release (claim, live-status policy, Dotypos cancel, failure marker, cancelled marker) for hold cleanup, late payment, and agent rotated holds | `features/checkout/backend/holds/unpaid-hold-release.service.ts` |
| Dotypos hold release step (live-status rule, cancel, failure marker) inside unpaid hold release, also used by session supersession | `features/checkout/backend/holds/dotypos-hold-release.service.ts` |
| Discount-code and voucher claims (admission, redemption, readmission, release) inside payment, late-recovery, and cancellation transactions | `features/discounts/promotion-claims.ts` (`PromotionClaims`); see [pricing.md](pricing.md#payment) |
| Referral invitation claims (first-booking admission, claim admission, first-paid check, redemption with attribution, readmission, release) and the referral lock step inside payment and late-recovery transactions | `features/referrals/referral-invitation-ledger.ts` (`ReferralInvitationLedger`); see the referrals skill |
| Paid fulfillment | `features/checkout/backend/fulfillment/reservation-fulfillment.service.ts`, trigger adapter `paid-fulfillment-triggers.ts` for queue `app/api/queues/workspace/paid-fulfillment`; 15-minute stalled-fulfillment sweep `apps/deskohub-workspace-api/src/paid-fulfillment-routes.ts` |
| Email delivery webhook | `apps/deskohub-workspace-api/src/webhooks/email-webhook-routes.ts` composes the ingress `shared/backend/email/delivery-reports.ts` with the handlers `customerAccessDeliveryReports` (`features/checkout/backend/fulfillment/reservation-delivery-reports.ts`; `ReservationFulfillment.recordDelivery` applies) and `campaignDeliveryReports`. PostHog-sent campaign mail reports through `POST /webhooks/posthog` and the `posthog-email-deliveries` cron, which poll PostHog's status API into the same handlers (`deskohub-workspace-operations` skill, `references/posthog-email-delivery.md`) |

Cloud Scheduler runs the cron schedules declared in `workspaceScheduleContracts` (`packages/workspace-infrastructure/src/contracts/schedule-contracts.ts`); `vercel.json` has no crons. Queue payloads are versionless; evolve their strict decoders directly and never add `schemaVersion`. No job may run more often than every 15 minutes, and jobs that run several times a day start on a quarter hour: production Neon suspends after five idle minutes, so anything more frequent keeps it running around the clock. `workspace-contracts.test.ts` enforces both. React to sooner work from the request or a queue instead.

## Data ownership and PII

Dotypos owns customer and reservation facts. The payment provider owns payment facts. The local database is a workflow, payment, legal, and recovery ledger:

- Store only `dotypos_customer_id` and `dotypos_reservation_id`; read Dotypos for reservation facts.
- `author_account_id` names the reservation author, the signed-in customer account whose submission created or resumed the reservation. Checkout requires a verified session, so every submission records one, and the column is `NOT NULL`. A superseding replacement records the account that submitted it. A draft another account authored isn't reused (`CheckoutAttemptUnavailableError`). Payment does not establish or change authorship. The domain skill's [reservation parties](../../deskohub-workspace-domain/references/reservation-parties.md) reference defines author and customer; the account skill's [durable customer account](../../deskohub-workspace-account/references/account-domain-and-routes.md#durable-customer-account) section covers storage.
- Never persist customer name, email, phone, free-form notes, payment instrument data, Nexi `customerInfo`, or raw provider payloads, in any column, JSON, event text, or log. The exceptions are the encrypted accounting snapshot ([accounting-documents.md](accounting-documents.md)) and a private office's invitee addresses in `reservation_invitees`: pgcrypto ciphertext (`encrypted_email`) plus a keyed HMAC digest (`email_lookup_key`, `sensitiveText`), never plaintext, deleted or reduced to a registered-customer link by the retention purge after `retain_until` (`features/reservation-invitees/`).
- Allowed: Dotypos and Deskohub IDs, HMAC checkout keys, provider order and operation IDs, active email delivery IDs, Nexi `securityToken` (on `payment_attempts` only), legal document paths and hashes, state enums, timestamps, normalized failure codes, amounts, currencies, and quote fingerprints.
- Server actions hold PII in memory only to find or create the Dotypos customer and derive transient key payloads. Nexi HPP creation may send the signed customer name, email, and phone as `order.customerInfo`; adapters never log or persist them.
- Shape repository inputs so PII has no destination field. `jsonb` schemas exclude contact fields, notes, and raw provider envelopes.
- Store confidential text in `sensitiveText` columns, and wrap confidential scalars that skip a column encoder, such as raw `sql` template values, with `sensitiveDatabaseParameter`; structured parameters pass through the shared recursive censor.
- A new column or JSON field that can carry customer-authored free text needs a separate privacy review.
- Never recreate a `checkout_return_state_tokens` table. Return pages derive context from signed URL state, route parameters, Nexi verification, and the durable rows.
- Administration reads current Nexi orders on demand and exposes only allowlisted fields; it persists no provider snapshot.

Discount and voucher tables (`discounts`, `discount_targets`, `promotion_codes`, `discount_codes`, `vouchers`, `discount_applications`, the redemption ledgers, and their customer-audience tables) hold only source-neutral configuration, Dotypos customer IDs, application snapshots, and claim state. `promotion_codes` is the one submitted-code namespace; discount codes and vouchers keep separate aggregates and claim ledgers. Operator mutations are in the administration skill's [discount reference](../../deskohub-workspace-administration/references/discounts.md).

Customer marketing consent lives in `customer_marketing_consents`, one row per Dotypos customer, behind legal's `MarketingConsentLedger` (`features/legal/backend/marketing-consent-ledger.ts`). Callers pass the choice, an explicit grant `mode` (`initial` or `explicit`, never inferred from the channel) and the channel; the ledger takes the marketing document version from `getLegalDocumentVersion` and the instant from the Effect `Clock`, read once before the write: `record` below the millisecond (`currentPreciseInstant`, as `Temporal.Now` gave), so a grant stored strictly later than a withdrawal renews even within its millisecond (an equal stored microsecond keeps the withdrawal); `withdrawActive` (one-click unsubscribe) at the millisecond (`currentInstant`), as before. `status` reads `absent`, `active`, or `withdrawn`; queries over many customers use `marketingConsentState(customerIdColumn)` inside their own SQL, the one definition of an active consent, never per-customer reads. The row stores no email address, so a changed or shared email never moves or merges a choice. A checked reservation-form box records an initial grant that never overwrites or reactivates an existing row; an unchecked box is a no-op, never a withdrawal. Account settings and the signed email link grant (reactivating a withdrawn row) or withdraw. `grant_source` records where the current grant was given (`reservation_form`, `site_tool`, `mcp_tool`, `account`, `link`): an explicit grant overwrites it, an initial-grant conflict and withdrawals keep it, and NULL marks grants recorded before the column, which means unknown; never backfill it. The trigger `customer_marketing_consents_keep_replaced` copies the row a new grant replaces to the append-only `customer_replaced_marketing_consents` in the same statement, whichever release writes it; never copy it from TypeScript, and extend the function when the consent row gains a column. Only `customer_marketing_consents` decides who may be emailed. Domain and database code name the browser-assistant channel `site_tool`, never after the browser API. Reservation terms acceptance is append-only in `legal_evidence_events` with source `payment_submit`. When one control captures both the early-performance request and the withdrawal-right acknowledgement, persist one consent fact, not one boolean per legal label. Acknowledgements live in the typed `legal_evidence_events.acknowledgements` jsonb (`legalEvidenceAcknowledgementsSchema`): `{"earlyPerformanceConsent": true}` on the terms event when consent was required, `{}` when an event carries none, and NULL only on events recorded before the column existed, which means unknown. Never backfill NULL rows from inference, such as re-running `isEarlyPerformanceRequestRequired` on stored dates; no durable source recorded the historical choice.

## Reservation orders

Each standalone reservation has a `reservation` order in `orders` with the same `id` and `correlation_id`; unlimited-pass days belong to their pass purchase order and have none. The reservation stays authoritative; the order mirrors it, and invoice eligibility, fulfillment leases, and every state transition keep reading the reservation. `orders.kind` also allows `pass-purchase`, which nothing writes yet; the passes work adds that writer.

- Ownership: payment attempts (`order_id`, required) and legal evidence events (`order_id`, nullable like their reservation link, cleared on delete) belong to their order. An accounting snapshot reaches its order through its payment attempt; it has no order column because snapshots are immutable. A payment attempt can have no reservation link when its owning order has another kind. Reservation accounting snapshots keep the reservation link in their frozen data. `findReservationOrderId` (`features/reservation/persistence-contracts.ts`) decodes a reservation ID as its order's UUID `OrderId` and finds none for unlimited-pass days and review-sandbox samples, which have no order of their own. Read paths treat none as no match; payment writes fail with their own domain error. Prefer an `OrderId` the caller already holds (a payment window's or attempt's `orderId`), and in SQL correlate through `payment_attempts.workspace_reservation_id` or the attempt's `order_id` instead of converting. Tests use `standaloneReservationOrderId` (`reservation-order-id.test-utils.ts`) and UUID reservation IDs.
- Status and access routes (`checkout-status-route.tsx`, `reservation-access-route.tsx`) read the order's kind with `loadOrderKind` (`features/order/backend/order-kind.ts`) and serve that kind's page. An ID with no order row goes to the reservation page, which owns not-found, the signed-out sign-in redirect, and review sandbox orders. The route parameter keeps its permissive reservation-ID decoding.
- `OpenCheckout.kind` names the order kind a Pay state pays for; the sealed Pay state itself stays reservation-only, so tokens in flight keep opening.
- `OrderPaymentHandlers` registers one handler per payable order kind. Checkout selects the handler from the verified Pay state. The handler admits an attempt and freezes its accounting snapshot in one transaction. Nexi webhooks select it from the attempt’s owning order kind, and direct finalization and late verification resolve the kind by order ID. The handler applies paid and terminal transitions and owns fulfillment and recovery. The reservation handler keeps those mutations, claims, and locks in the existing reservation transactions.

- The database owns the mirror. Triggers from migration `20261109124140_payment_order_mirror` upsert the order (`mirror_reservation_order`) after every reservation insert and every update that changes a mirrored fact, and delete it with the reservation. Never write reservation orders from TypeScript, and never add an application-level mirror call to a reservation writer.
- Mirrored facts: `dotypos_customer_id`, `payment_state`, `fulfillment_state` (including `awaiting_delivery`), `active_payment_attempt_id`, `paid_at`, `fulfilled_at`, `fulfillment_failed_at`, `fulfillment_failure_code`. `id`, `correlation_id`, `kind`, and `created_at` are set once. When a reservation column becomes an order fact, extend the function's `SET` and change guard and the update trigger's `WHEN` list together in a new migration.
- `orders.updated_at` is the reservation's `updated_at` at the last mirrored-fact change. Writes that change no fact, such as fulfillment lease renewals, leave the order untouched.
- `orders.active_payment_attempt_id` is a plain scalar without a foreign key; a reverse reference would make attempt writers and the mirror lock each other's rows.
- Reservation writers take the order ID at the payment boundary from `findReservationOrderId` or an `OrderId` they already hold. The attempt check `payment_attempts_reservation_order_match_check` requires a matching order ID whenever the reservation link is set. The `payment_attempts_order_link` trigger requires the link for reservation orders and still fills an omitted order ID from the reservation on rolling deploys. The legal-evidence check requires the IDs to agree while both are set, and `legal_evidence_events_order_link` fills an omitted order ID on insert.
- Lock contract: the mirror takes row locks only, never an advisory lock. It locks the order row (`FOR NO KEY UPDATE`) inside the reservation statement that already holds the reservation row, so order rows add no wait edge between writers; old and new code run the same sequence. Attempt foreign key checks take `KEY SHARE` on the order, which never conflicts with the mirror. Nothing else may lock or delete reservation orders.
- The function refuses an existing order with the reservation's ID but another kind or correlation ID. Another order holding the reservation's correlation ID fails on the unique constraint.
- The migration starts with `SET LOCAL lock_timeout = '5s'`: a deploy blocked behind long reservation or attempt writes fails with `55P03`, applies nothing, and is rerun. Its set-based backfill relies on the table lock `CREATE TRIGGER` takes on `workspace_reservations`; never rerun it online without that lock.
- Tests: `db/schema/payment-order-mirror-migration.postgres.test.ts` (backfill, rerun no-op, collisions, lock timeout), `db/schema/reservation-order-mirror.postgres.test.ts` (triggers and lock interleavings), and `db/schema/order-owned-payments-migration.postgres.test.ts` (order ownership backfill, insert links, legal evidence match and delete). Repository suites check the mirror with `readReservationOrderMirror` from `shared/testing/workspace-postgres-test-database.test-utils.ts`.

## State machines

State types and check constraints are in `db/schema`. Repositories guard every transition with the expected prior state.

### Failure codes and outcomes

Failure codes explain a row to people and logs. No decision compares one. What a decision needs is stored beside the code in a typed column:

- `workspace_reservations.hold_outcome`: how the hold or its creation failed (`reservationHoldOutcomes`). Write it with `holdOutcomeColumns`, or `explainedFailureColumns` for a failure nothing depends on (`features/reservation/backend/hold-outcome.ts`).
- `workspace_reservations.fulfillment_email_failed`: only the customer's email failed, so a later delivery completes the booking.
- `payment_attempts.unpaid_outcome`: how an attempt ended unpaid (`paymentAttemptUnpaidOutcomes`). Write it with `unpaidOutcomeColumns` or `explainedEndingColumns` (`features/checkout/backend/payment/unpaid-outcome.ts`).
- `workspace_reservations.cancellation_cause` alone tells a staff cancellation or a withdrawal (`isCancelledOnRequest`).

A new failure that a later step must recognise gets an outcome, not a compared code. Whether any failure is recorded may still count: a restore needs `failure_code` to be null. `renamed-failure-codes.postgres.test.ts` renames every code as it is written and compares the decisions.

The triggers `workspace_reservations_derive_outcomes` and `payment_attempts_derive_outcome` fill the columns for a server that writes only codes. Drop them once no such server can run again, before renaming a code.

### Reservation state

- `draft -> creating_hold -> held`; `creating_hold -> draft` only if Dotypos definitely created nothing; `creating_hold -> cancellation_failed` if the hold exists but local attach or cancel fails.
- `draft -> hold_expired` with `hold_outcome = 'replaced'` when another submission books past a draft (`replaceDraft`). Dotypos holds nothing for a draft, and only `claimHoldCreation` lets a request create its hold, so of the two exactly one wins.
- `creating_hold` with `hold_outcome = 'unconfirmed'` when the answer to the create leaves open whether it was stored (`DotyposUncertain`: a lost reply, a 5xx, 408 or 409, or an empty answer after its retries; or the request was cut off): Dotypos may hold the booking. See [Unconfirmed hold creations](#unconfirmed-hold-creations). It goes to `held` once the booking is found, to `cancellation_failed` with `left_for_staff` when only staff may decide, and to `hold_expired` when no booking appeared within a day.
- `held -> confirmed` after verified payment. Only Unlimited pass days pass through `confirming` in between.
- `held -> cancelling -> cancelled` for an expired unpaid hold or an unsuccessful terminal payment. `hold_expired` is then the `cancellation_cause`, not a state.
- `creating_hold -> hold_expired` when a hold ends without an attached Dotypos booking: an Unlimited day whose booking Dotypos refused or that was released before it was requested, a Team Table checkout past its deadline, or a create whose reply was lost and whose booking never appeared. Reconciling a Team Table claim can still find and cancel its booking, which moves the row on to `cancelled`, and recovering a late payment for an Unlimited purchase can hold the day again.
- `cancelling -> cancellation_failed -> cancelling`.
- `confirmed -> cancelling -> cancelled` only through operator cancellation. It keeps paid and fulfillment facts, marks paid Nexi attempts `refund_state = 'required'`, refuses while the first delivery is `processing` or `awaiting_delivery` (a [finished booking](#finished-bookings) can be cancelled during a resend), and requires confirmed provider removal before retiring a live or ambiguous PIN. The transaction that completes it calls `recordOperatorCancellation` (`packages/workspace-backend/src/features/administration/reservation-cancellation-record.ts`), which writes the audit entry and gives back the Entry pack entry that paid the booking (`returnSpentEntryPackClaim`) when the `operator_cancellation` audit event falls on or before the Prague day Dotypos holds; every staff surface ends there. A `withdrawn` or `cancelled` pack keeps its spent entries: `EntryPackWithdrawals` and `cancelPackBookings` release the claims of the bookings they cancel themselves.
- A customer's withdrawal takes the same path, but never waits for `awaiting_delivery`: the report may never come, and it can't change that the contract ended. It waits only for a `processing` run that is sending the email now, and settlement retries it after the run ends. A run without progress past `staleProcessingCutoff` (`features/reservation/fulfillment-run-staleness.ts`) no longer blocks it. `cancellationBlockingDeliveries` (`features/reservation/reservation-cancellation-policy.ts`) holds both rules for the check and the claim. An Entry pack's withdrawal cancels its later bookings by the same rule.
- A withdrawn booking counts as cancelled from the moment its withdrawal is recorded, while its row can still read `confirmed`. `isWithdrawnReservation` (`features/reservation/backend/withdrawn-reservation.ts`) is that fact's one home, for the reservation's own withdrawal and for one from the Entry pack that pays for it. Queries embed it; other callers ask `WorkspaceReservationRepository.isWithdrawn`, `findWithdrawn` for a list, or `isWorkspaceReservationWithdrawn`. Account history, checkout status, access codes, invitations and the grant claim all read it. Staff views keep showing the unfinished cancellation.
- Recovery never claims or sweeps a withdrawn booking's fulfillment, and every run checks `stillBooked` right before it sends, so a crashed run can't send a confirmation or door code after the withdrawal.
- A booking cancelled only in Dotypos stays `confirmed` until an operator cancels it in Workspace, which then writes nothing to Dotypos. `workspace_reservations.dotypos_cancellation_seen_at` holds the first sighting while Workspace held the booking: `reconcileReservationAccess` (the Dotypos webhook), the cancellation itself and a pending Entry pack cancellation write it through `recordDotyposCancellation`, page reads never do, and a read showing the booking held again, or a restore, clears it. Writing it must leave `updated_at`, the claims' fence. A sighting by the end of the booked Prague day returns the entry. A later one, including any cancellation nothing recorded, refuses with `cancelled_in_dotypos` until the input's `dotyposCancellation.cancelledInTime` answers, but only while an entry could go back (`asksCancelledInTime`). `dotyposCancellation.bookingUpdatedAt` is the Dotypos version the operator saw; a different version, or a booking no longer cancelled, refuses with `changed`. `checkDotyposCancellation` reads the booking again just before the claim, because nothing is written to Dotypos that would expose a later restore. The `cancellation_completed` audit event stores the answer as `cancelled_in_time`, null when nobody was asked.
- `cancelled -> confirmed` only through [administrator restore](#administrator-restore) of a paid, confirmed reservation whose operator cancellation finished cleanly. Apart from a payment retry taking the order's own unpaid hold again, nothing else leaves `cancelled`. Cleanup finalizes a cancellation only while the row is still `cancelling`, unpaid, and unconfirmed.
- Never create a second Dotypos reservation for one `checkout_attempt_key`, or a replacement in the same session before the prior local and Dotypos reservations are cancelled.
- Administration may overlay a live Dotypos `CANCELLED` status as an operator attention state when the local row is stale. Keep the overlay read-only: it never persists a transition, authorizes access, triggers recovery, or claims Deskohub cancelled the booking.

### Payment state

- Aggregate `workspace_reservations.payment_state`: `not_started -> pending -> paid | failed | cancelled | expired`. Zero total goes `not_started | failed | cancelled | expired -> paid` atomically with inserting the internal attempt. `paid` is terminal.
- Attempt `payment_attempts.state`: `created -> pending -> paid | failed | cancelled | expired`. Internal attempts are inserted `paid`, have exactly zero amount, and no provider fields.
- Terminal aggregate updates require the active attempt ID and apply only while the aggregate is `pending` on a `held` reservation. Update attempt and aggregate in one transaction; a retry may reapply a matching pair as a no-op but never leaves one side terminal.
- A verified unsuccessful notification whose guard fails (attempt already expired locally or no longer active) is accepted and marked processed without change. Keep a failed paid-transition guard retryable: a later delivery may route it to late-payment recovery.
- A new attempt after a failed, cancelled, or expired one is allowed only while the reservation is `held` and its hold deadline is valid.
- Only the late-payment recovery transaction may promote a failed, cancelled, or expired attempt to `paid`.

### Refund state

`payment_attempts.refund_state` is the single source of refund work: `not_required`, `required`, or `refunded`. The attempt stays `paid` throughout. A recovery flow that ends in refund marks the same attempt `required` atomically; never add a competing refund queue.

### Fulfillment state

- `not_started -> processing -> awaiting_delivery | fulfilled | failed`; `awaiting_delivery -> fulfilled | failed`; `failed -> processing`.
- `fulfilled -> not_started` when a finished booking's access period moves (`reopenAccessDelivery`), so its new access details are sent.
- `fulfilled -> failed` only for a matching failure or bounce event strictly newer than the current delivery's completion: the later of `fulfilled_at` and `access_delivery_refresh_at`.
- `failed -> fulfilled` only with `fulfillment_email_failed` set and a matching delivered event strictly newer than `fulfillment_failed_at`.
- Fulfillment runs only when `payment_state = 'paid'`.

#### Finished bookings

`fulfilled_at` is when the booking finished: its first completed delivery. `fulfillment_state` is the state of the latest access send. The two differ while a moved booking's new access details are sent.

- Ask `isFulfilledReservation` (`features/reservation/fulfilled-reservation.ts`, or `fulfilled_at is not null` in SQL) whether a booking is finished: customer status, staff status and counts, cancellation, invoices and campaign audiences. Read `fulfillment_state` only to run, retry or report the current send.
- `fulfilled_at` also starts the customer's withdrawal period, because the terms conclude the contract on delivery of the confirmation. Null means the period hasn't begun. `getReservationWithdrawalPeriodEnd` (`features/reservation/reservation-withdrawal.ts`) is the only source of a reservation's end date; never derive one from `paid_at` or the accepted terms.
- Compare `legal_evidence_events.document_key` with the evidence keys (`termsAndConditions`), never with `LegalDocumentKey`, which holds the page paths (`terms-and-conditions`).
- `fulfilled_at` never moves once set. A resend's completion advances `access_delivery_refresh_at` instead, which dates the delivery that a later bounce must be newer than. The delivery that finishes the booking clears `access_delivery_refresh_at`, so on a delivered row a set instant means an earlier delivery finished it: a bounce clears `fulfilled_at` only when that instant is null. Rows resent by releases that moved `fulfilled_at` keep theirs too.
- `getAccessUpdate` (`workspace-domain`, `features/checkout/access-update.ts`) names the outstanding resend, `pending` or `failed`. Every surface that shows a finished booking must show it too, so finished never hides a customer without current access details. The mobile app mirrors it in `orderAccessUpdate`.
- `accessUpdateFailedCondition` (`features/reservation/backend/access-update-failure.ts`) alone decides that a resend is `failed`: its send failed, its grant is `failed` or `uncertain`, or it is undelivered `fulfillmentGracePeriod` after the move. Checkout status then reports `fulfillmentStatus: "failed"`, account history `requires-attention`, and staff views `confirmation_issue` and the `needs_attention` filter. Select it with the row; never repeat the time check in a surface. Nothing retries a `failed` resend automatically: `reconcileReservationAccess` sends it again on the next Dotypos change, and the stalled-fulfillment sweep covers only `not_started` and `processing`.
- A finished booking can be cancelled mid-resend, so `ReservationFulfillment` checks that it is still confirmed right before it sends new access details.
- A report for a send that already went out is recorded whatever the reservation state, and answers the provider with success. Ledger writes for a send keep `updated_at` while the row is `cancelling`, because the cancellation owns the row by that stamp.
- Once the customer withdrew, checkout status answers `reservation_cancelled` even while the cancellation is unfinished, so a report recorded meanwhile never shows the booking as finished.
- `issueAfterFulfillment` skips a `cancelling` or `cancelled` reservation without an invoice before it writes the buyer to Dotypos. A cancellation claimed after that check is refused by issuance under the row lock and skipped the same way; Dotypos may then already hold the buyer. No report is left to retry the invoice, so the administrator restore issues it.

## Checkout session and attempt keys

- `checkoutSessionId` groups the rows created while a customer moves between Reservation and Pay. It survives deliberate resubmission.
- `checkoutAttemptId` identifies one mounted-form submission and its immediate transport retries. A changed value or new mount is a new attempt.
- Neither identifies a Dotypos reservation. Only HMAC digests are stored, in `checkout_session_key` and `checkout_attempt_key`.
- The attempt key binds the normalized reservation, including contact and billing details, so replaying an opaque ID with different inputs can't reuse a hold. Marketing consent is excluded.
- The normalized reservation, and so the attempt key and signed Pay state, keeps the phone as the customer entered it (trimmed). Parse it to a `PhoneNumber` only where a provider call or profile write needs one (Nexi customer, Dotypos lookup, first profile); normalizing it earlier would change in-flight keys and Pay state.
- A phone without a country calling code is read in the default region of the submission's locale (`defaultPhoneRegion(locale)`). Input schemas (forms, Server Actions, query and sealed contact) take that region as a parameter; the normalized reservation carries no locale, so its schema checks only region-free shape. The signed Pay-state schema has the locale and re-checks the phone in `defaultPhoneRegion(state.locale)`, so a token whose phone fails today's rule doesn't open. Every parse uses the region of the locale the input was validated in: the submission's, the Pay state's own `locale`, or the locale sealed with the contact.
- Both payloads are `JSON.stringify` of a fixed object shape. Never sort keys or join a tuple.

Lookup keys survive `CHECKOUT_PAY_STATE_KEYS` rotation. Each configured key derives an HKDF subkey; new rows store the active key's `<kid>:<hex>` digest. Lookups accept every configured key's prefixed digest plus the legacy ring-keyed digest: an unprefixed hex HMAC keyed by the whole configured string. Never look up a single freshly derived key.

- Every row of a session stores the same session key. Before inserting, resolve the session's latest stored key under any accepted derivation and reuse it.
- Draft creation runs in one transaction behind `WorkspaceLocks.checkoutSession` on a rotation-independent key derived from the raw session ID (`deriveCheckoutSessionLockKey`), then inserts only if neither the attempt nor the session exists under any derivation.

### Rotating `CHECKOUT_PAY_STATE_KEYS`

The value is an ordered `kid:base64url-32-byte-key` list. The first entry is active: it seals new Pay-state tokens and derives new lookup keys. Every entry opens its tokens and is accepted for lookups. Code reads it only through the `SealedStateKeys` capability (`shared/backend/sealed-state-keys.service.ts`): its `ring` seals and opens every sealed state, including purpose-bound auth return state, whose tokens live 30 minutes, and its `configured` string keys only the ring-keyed lookup digest. Wait out the longest token lifetime before retiring a key. Also verify that no `reservation_invitees` row is still sealed under the retiring `key_id`. The active key derives separate HKDF subkeys for invitee address encryption and email lookup. All configured keys match verified email lookups. The retention cron clears addresses after access ends plus 30 Prague days, including rescheduled access.

Pay-state and advertised-price tokens keep the purposeless sealed-state format (`makeLegacySealedState`), and `checkout-state-token-formats.test.ts` pins their bytes along with the stable Pay URL. Open Pay pages and agent links hold such tokens, so a change that fails those pins breaks tokens in flight. Boundaries provide `SealedStateKeys.Default`; tests provide `TestSealedStateKeys` or run through `runSealedState` (`shared/testing/sealed-state-keys.test-utils.ts`) for another ring or a stopped clock.

Before any change to the value, including the one-step replace below, confirm with a read-only query that no `held` row or row with `pending` payment stores an unprefixed (ring-keyed) `checkout_session_key` or `checkout_attempt_key`. Any edit to the string stops those digests matching, which breaks lookup and late-payment recovery and lets a resubmission create a duplicate hold. The same check gates removing the ring-keyed derivation from lookups.

Rotate in three complete deployments:

1. **Stage.** Append the new entry after the active one.
2. **Activate.** Once only the staged configuration serves traffic, move the new entry first.
3. **Retire.** Remove the old entry only after a read-only query finds no `held` or `pending`-payment row whose `checkout_session_key` has its prefix, and at least one Pay-state token lifetime after activation.

Never prepend a new key in one step: an old worker could neither open new tokens nor find new lookup keys.

Production stores the value as a Vercel sensitive variable that can't be read back, and every phase rewrites the whole list. Confirm the developer can supply the current entries before staging. If they can't, the only option is a one-step replace followed by a production redeploy. It breaks every open Pay page, so do it at a quiet time and only after the ring-keyed and retire checks pass. Orphaned holds still reach cleanup, which works from reservation IDs.

Office checkout derives seats from the normalized list of people and binds that list, in order, into the checkout attempt key. The draft transaction records the contact's attendance flag and the sealed invitee rows together. Pay and eligible payment retries read the list by order ID. The Pay token and edit URL carry no invitee addresses. An office booking without a people list keeps its supplied seat count for legacy apps and assistant clients. Supersession removes the replaced order's invitee rows. A released hold with an ended payment keeps the list while the same order can still be retried, through the booked interval. If the list is incomplete, retry uses a fresh checkout.

## Supersession

Resubmitting the reservation form from checkout never reuses or mutates a Dotypos reservation, even with unchanged values.

- An exact attempt-key match is an idempotent retry.
- Otherwise, serialize per session: claim the previous unpaid row, require live Dotypos status `NEW`, cancel it, mark the local row cancelled, and create a new local row and Dotypos reservation under the claimed row's session key. A Dotypos `CANCELLED` reservation may be finalized locally; any other status must not be deleted.
- `reservation-supersession.ts` is the one rule for which unpaid hold may be replaced, as a function (`findSupersedableHold`) and as the same SQL condition (`isSupersedableRow`). Checkout, availability, agent bookings and Entry pack balances use it. Change both forms together; `workspace-reservation.repository.postgres.test.ts` compares them.
- Money that arrives after a payment ended doesn't keep the hold. Until its recovery marks the row paid, the row can be replaced, and the recovery then refunds that money. A row the recovery marked paid is left alone. `reservation-holds.service.postgres.test.ts` runs both services in either order and interleaved.
- If the previous row has pending or paid payment, leave it to its own lifecycle and rotate the submission into the attempt's own checkout session.
- If it isn't `NEW` or its cancellation fails (log it), leave it to its own lifecycle too, but continue in a session named after it (`isSuperseded`). Clients keep sending their first session ID, so every later change finds the hold made there and replaces it instead of leaving one hold per change.
- Never wait for a draft: no request may be working on it, such as after Dotypos refused its hold. The submission replaces it at once, or rotates past another account's.
- One submission waits at most `holdWaitBudget`, over all its waits, for a `creating_hold` or `cancelling` row, then fails with `CheckoutAttemptUnavailableError` marked `stillInProgress`, which the customer API answers with a retryable 503. Keep the budget well below the app's 15-second request timeout and the 10-second timeout of the account lock. An app request keeps running on the server after the app gave up and holds that lock, so a longer wait also fails the customer's next checkout.
- Every row keeps its own cleanup deadline and scheduled cleanup task. Never refresh or transfer a task.
- Reject stale Pay state unless its exact local reservation is still current for the session, held before its deadline, and live Dotypos still reports it pending; the deadline is checked again after the Dotypos read. `PayableCheckout.open` and `reconfirm` own that check, and `CheckoutUnavailableError` carries the refusal reason, the restart kind, and a paid order's id for resubmit recovery. Callers own the ordering: call `reconfirm` again immediately before signing a price or creating a provider payment session.
- Never supersede a session's current reservation that another account authored; rotate the submission into a fresh session instead.

### Unfinished Unlimited purchases

Starting an Unlimited purchase retires every other Unlimited purchase the same buyer left unpaid (`findUnfinishedUnlimitedDrafts` in `features/passes/backend/unlimited-pass-drafts.ts`), whichever surface or device started it. The start-date list treats the same purchases' places as free, so the two never disagree.

- The server finds them. `supersedeOrderId` is only needed for an order the client never got an answer for: it leaves a marker that voids that order's first request if it arrives late. The predecessor list of `Passes.unlimitedStartDates` is accepted and ignored.
- A pass order that replaces another takes over its discount code (`carried-discount-code.ts`). The website and the app name the replaced order in `discountCodeOrderId`; Unlimited falls back to the orders it supersedes, so older apps and agents carry its code too. When a rolled-back server refuses the field, the app sends the same order without it and Pay keeps the code for another try. A code that can't be applied is stored in the quote as `unappliedDiscountCode` with the reason, and Pay shows it.
- Retirement and payment admission take the same order section, so a draft is either retired or being paid. A purchase with a started payment is never retired. A new one for the same holder and overlapping days is refused with `payment-in-progress` and that purchase's ID.
- Never retire an order that a scheduled renewal made.
- A retired purchase's day that can't be released in Dotypos still counts as taken.

## Agent bookings

The customer MCP tool `start_reservation` (`features/agent-tools/start-reservation.tool.ts`) books through the same `prepareWorkspacePayState` as the reservation form. Only the channel differs.

- Each caller authenticates its own channel before the shared operation: the form's Server Action verifies BotID (`prepare-pay-state-form.ts`), and the MCP route authorizes the agent's OAuth token. Keep BotID out of `prepareWorkspacePayState`; the account activity guard stays inside it.
- Agent-only inputs travel in the `BookingAgent` context service (`features/reservation/backend/booking-agent.ts`), which only the MCP tool provides. Never add them to the Server Action schema, which rejects excess properties. With an agent, the operation records `agent_client_id` and `agent_selection_key` on new and replacement drafts, labels a marketing grant `mcp_tool`, and refuses an account without a bookable profile (no profile, no name, or no phone) with `AgentBookingProfileRequiredError` instead of saving one: the customer completes the profile on the site.
- The tool derives the checkout IDs (`agent-checkout-identifiers.ts`): one session per account and agent client, so a new selection supersedes the client's previous hold, and a selection key per session and complete selection that names the booking request, with no time component. New agent rows store it in `agent_selection_key`.
- `resolveAgentCheckout` in `reservation-booking.service.ts` continues a request from its latest reservation (`findLatestByAgentSelectionKey`). An attempt is `deriveAgentCheckoutAttemptId(selectionKey, previous reservation)`, so the attempt that created the latest reservation is recomputed from the one before it at any time of day:
  - Open (draft, in-flight transition, or held, `not_started`, before the deadline): continue under its own session (the agent session, or the session promoted from its attempt) and attempt, so the exact attempt match reuses it. If the attempt key no longer matches, for example after a profile edit, treat it as ended when it is in the agent session (so it is superseded). In a rotated session, replace it if it is a draft; otherwise refuse with `CheckoutAttemptUnavailableError` until it ends, because a new hold would leave it in place. Continuing a draft, or a booking just adopted after a lost reply, first cancels the client's other holds, as a next attempt does.
  - Held with `pending` payment: keep it. Return its Pay link while that is valid; afterwards refuse with `AgentBookingPaymentInProgressError` (`payment_in_progress`). Never hold again or cancel.
  - Anything else ended: start the next attempt in the agent session, which supersedes or rotates past the session's current reservation as usual. First, `supersedeRotatedAgentHolds` cancels the client's held, unpaid holds outside the session the request continues in, here the agent session (`findSupersedableByAgentClient`, filtered by author account and `agent_client_id`) through the same claim and Dotypos check as session supersession. Once the agent session's reservation is paid or payment-pending, every new selection rotates, so without this step the previous hold would stay payable beside the new one. A hold with a pending or completed payment is never claimed, and another assistant's or another account's hold is never cancelled.
- Overlapping calls of one agent request form one chain. A draft names the reservation it follows (`agentFollowsReservationId`), and the database makes it only while that is still the request's latest, checked and inserted under `WorkspaceLocks.agentBookingRequest`. A call that lost its place gets `AgentRequestMovedOnError` and starts again from the request's latest reservation (`followAgentRequest`). Never insert an agent draft from an earlier read alone: later calls recompute an attempt from the latest two rows, so a row outside the chain locks the request out or leaves a second live booking.
- An agent hold is anchored at its booking instant: the deadline is `bookedAt` plus the Pay-state lifetime, and its Pay state is issued as of that instant (`toReadyResult` `stableLink`) and sealed deterministically with a synthetic IV (`issuedAt` and `deterministic` options of the Pay-state codec). A repeat re-quotes at the anchor and so returns a byte-identical Pay URL. The token never outlives the hold, and nothing extends it. The URL changes only when what it seals changes: a Pay-state key activation, a price or discount change, or a profile or locale change. The browser checkout keeps random IVs and seal-time claims.
- Agent bookings use the account's profile contact and personal billing without an invoice; business billing and invoices stay on the site.

## Review account sandbox

App-directory review accounts (`customer_accounts.review`) book in a sandbox owned by `features/review-accounts/`. Existing services only branch into it:

- `prepareWorkspacePayState` checks the account under the account lock, before the office gate and `resolveAccountCustomer`. A review booking affirms the advertised price, then `ReviewSandbox.prepareHold` stores a simulated hold in `review_account_holds` and returns a `ready` result whose `redirectUrl` is the payment-disabled page. Nothing reaches Dotypos, Nexi, availability, hold cleanup, consent, or `workspace_reservations`/`payment_attempts`, and the operation captures no pre-payment outcome, success or failure. `starts_at`/`ends_at` hold the occupied interval, as Dotypos would: a meeting room with early setup starts 15 minutes before its booked start, and `toSandboxReservation` reads the booked start back for the history, the status and booking again.
- Holds mirror agent semantics within a checkout session: the same selection (agent selection key or site attempt, bound to the reservation) returns the open hold; a new one cancels the session's open hold first. A hold lapses after the Pay-state lifetime; nothing cleans it up.
- Every review account also shows computed samples (`getReviewSampleReservations`): a past cowork day and an upcoming meeting room relative to today, with IDs stable per account (`review-sample-…`).
- `CheckoutStatusService` falls back to `ReviewSandbox.status` only when the order isn't in the ledger. `ReservationAuthorizationService` grants a sandbox order the author's `view-status`, never `view-access-code`. Status views and history items carry `reviewSandbox`, which hides access links.

## Payment providers

Nexi is the default. A protected Vercel preview can set `WORKSPACE_PAYMENT_PROVIDER`
to `mock` or `fallback`. The Nexi health route reports the configured mode in
`paymentProvider`. Keep Deployment Protection enabled and pass the automation
bypass through the existing preview access flow.

`isTestPaymentStage` is the only rule for where test payments can exist:
`preview` and `sandbox`. Starting, reading, settling, retrying and reopening a
payment on the backend all get the mock adapter from `testPaymentProvider`,
which applies it, so a production, development or unnamed stage has none. The
website also needs its bypass secret and the configured mode.

An installed preview binds its API to the simulated provider through
`previewExternalProviders`. `checkoutPaymentSelection` requires the preview
stage and checks an explicit mode against the installation. Keep
`checkoutProviderLookup` on that provider for both reopening and retry.
An old Nexi attempt is inactive here, even with sandbox credentials present.
No connection fallback may start a second payment for an unresolved attempt.

Entry-pack and Unlimited checkout setup and repricing take no provider
from the caller. Use `websiteHostPaymentChannel` to select the installed
API’s mock provider. Ordinary hosts keep Nexi for these steps. Payment and
status requests name their mode explicitly and still use
`websitePaymentChannel`. Keep the internal `hostPaymentProvider` symbol
out of the RPC schema.

An installed preview fulfills a paid pass on the buyer's own API, including
a fully discounted purchase. The return and the webhook can arrive in either
order. Use the same fulfillment service for both. The checkout already has
the buyer's terms and calendar. The webhook supplies its recovery versions.
Ordinary web checkout still returns order IDs for the website to fulfill.

Website and app checkout, payment status, hold cleanup and pass purchases
settle through `paymentFinalizationRuntime` in `checkout-payment-runtime.ts`.
Give a new surface a `PaymentChannel` there instead of assembling payment
services again. `websitePaymentChannel` collects messages and analytics for
after the step. `containerPaymentChannel` sends both itself and fulfills in
process when the queue refuses.

Production provides the Nexi-only Layer. The protected preview Layer loads
the mock adapter when enabled. The mock hosted and webhook routes check
availability before running a handler.

In `fallback` mode a fresh checkout uses Nexi. Ordinary Try Again can admit
one mock successor for a synthetic customer on that protected preview. The
signed retry state must identify the newest terminal Nexi attempt, which must
carry `unpaid_outcome = 'fallback_eligible'`. A hosted-page request proven
to have failed before connecting records `hpp_request_not_sent`. A marked
attempt with no attached page or token needs no Nexi lookup in protected
preview fallback mode. Otherwise the attempt uses the ordinary Nexi retry
check. A missing Nexi order permits retry only with that pre-connection
evidence and neither a hosted page nor a token. For other attempts with the marker, Nexi must report the
expected order ID, amount, and currency, an empty operations list, and no
payment activity. Admission checks that the checkout is still unpaid, has no
unresolved recovery, and still has the marked attempt as its newest attempt.
Every attempt uses its stored provider for later operations.

Entry pack Pay carries the exact ended attempt shown by retry Pay. The initial
submission carries no prior attempt. Admission checks the submitted identity
under the order lock and writes legal evidence in the same transaction as the
new attempt. Stale approvals return the buyer to private status.

A pass payment Nexi reports as failed with no money held (`declined` from
`LatePaymentVerificationService`) shows as failed or cancelled, without a
retry: Nexi's page may still take another card, and a payment there settles the
same order. `paymentPageOpen` says so until the attempt's 30-minute window ends,
and the website's page keeps refreshing meanwhile. Only `confirmed_unpaid`, which Nexi never proves, offers a retry.
An inconclusive answer stays `checking`.

The mock payment page requires a session capability. Its database table holds
the capability digest and the first approved or declined outcome, independently
of the checkout attempt. The form redirects through the standard checkout
return. `POST /api/preview-payments/mock-payment` takes `eventId`, `paymentId`, and
`token`. The webhook verifies the session's authoritative state before
applying the shared payment lifecycle.

### Nexi session creation

- Meeting-room checkout stays eligible after its start until its exclusive end. Check the end at reservation submission and immediately before creating any payment attempt. Returning an already-created matching active session is recovery, not initiation: return it before the end check, and never use recovery to create a replacement.
- A definitive HPP rejection or pre-connection failure marks the attempt failed and releases its claim atomically. HPP creation sends one Node HTTP request without following redirects or replaying a 421 response. Only verified connection establishment failures can terminalize an attempt that is still `created`. A connection reset, a request timeout, or any other ambiguous outcome keeps the attempt and claim so the active attempt blocks a second charge.
- Every failed session request stores why in `last_provider_status`: `hpp_request_not_sent`, `hpp_create_timeout`, `hpp_create_network_error`, `hpp_create_invalid_response`, or `hpp_create_http_<status>` with the error code when Nexi sent one (a `GW`/`PS` code, another short code such as `XY0001`, or the word `unrecognized` for anything else) and the recognized rejection reason when present (such as `invalid.merchant-url`). Keep it a closed classification; provider text can echo customer data. Cleanup keeps the stored reason when it fails the attempt, else writes `hpp_create_unconfirmed`.
- Nexi has no idempotency key for `POST /orders/hpp`, and `GET /orders/{orderId}` returns no hosted page. So never resend a creation without asking Nexi first. An attempt still `created` without a security token never showed a payment page: its address exists only in the creation's answer. `attachProviderSession` stores one page per attempt, and only that page is handed out. That is the protection. What Nexi does with a second creation for the same order ID is unverified, so rely on nothing there.
- When Nexi answers a creation with a 5xx, `startPaymentSession` looks the order up (3 seconds, `hostedPaymentOrderLookupDeadline`). Only a 404 sends the creation once more, for the same attempt and order ID. A found order, a failed lookup, a timeout or a lost connection sends nothing.
- Paying again reopens an attempt whose creation failed (`isUnopenedPaymentAttempt`: `created`, no token, a stored `last_provider_status`, before its abandonment cutoff) instead of starting another. It runs under the account lock, in a shared payment window too, so two presses send one creation. A 404 creates the page for the same attempt, so its claims, evidence and price stay as they are. The page then gets the usual 30 minutes from its opening, so the hold can end later than after the failed press alone, but never later than after a first press at the end of the hold. A found order answers `in_progress`, or `pending` for a pass, until the ordinary cleanup. A failed lookup is an error the customer can retry. An attempt without a stored status may still be waiting for Nexi's answer and stays protected.
- A 4xx to a repeated creation ends the attempt only after another lookup answers 404. An earlier request may have gone through.
- An attempt that ended without a page is proven unpaid by a 404 (`PaymentRetryProviderCheck`, `LatePaymentVerificationService`), so "Try payment again" works for it.
- `PaymentProviderError.pageCanBeAskedForAgain` separates these failures from a refusal. Website bookings and passes then say that the payment page couldn't be opened.
- Once the pending attempt exists, HPP creation and attachment run uninterruptibly, so the action deadline ends the submit only before the attempt exists or after attachment. A retried submit reuses the attached session.

### Timeouts

Each Nexi request times out after 5 seconds in production and 30 seconds elsewhere (`getNexiRequestTimeoutMilliseconds` in `shared/backend/config/nexi.config.ts`). The sandbox can exceed 5 seconds to create a hosted page, and each timeout leaves an ambiguous `created` attempt, so test environments wait instead of retrying. Keep every deadline that wraps a Nexi call above one full request plus surrounding work:

- Pay submit: `getCheckoutSubmitDeadline` (one Calendar load, one Dotypos request attempt without its retries, two Nexi page requests with one order lookup each, and 10 seconds of overhead).
- Status refresh: one shared 40-second verification budget (`refreshVerificationBudget` in `checkout-status.service.ts`) passed to `verifyPaymentOutcome`; on expiry the page reports `provider_verification_failed` and renders stored status. If finalization returns `not_pending`, late-payment verification starts only if one full Nexi request still fits; otherwise it logs the deferral and the next webhook or refresh starts recovery. Never shorten that lookup below one full request. The account modal's status route shares this refresh. An order also payable by QR refreshes its open card attempt with the same budget; its QR payment settles through the Fio worker, and an ended card is left to the late-payment sweep.
- Webhook: `verify({ patient: true })` retries 5xx, 429 and network failures for about 13 seconds of backoff, waits out a `Retry-After` of up to 20 seconds, and stops after 30 seconds in production (`getNexiPatientLookupDeadline`). Nexi's sandbox answered every request with 503 for spells of seconds, longer than the ordinary three retries. Never ask patiently where a customer waits.
- Queue and cron verification use the ordinary three retries: hold cleanup's queue redelivers, and the sweeps run again. The late-payment and pass sweeps cap each lookup at 8 seconds.

Every failed Nexi try logs `Nexi request try failed` with its status, `retryAfterSeconds`, and Nexi's error code. A code outside the documented `GW`/`PS` ones is logged as `unrecognizedErrorCode`, or as `unrecognized` when its form could hold customer data. Never log the body.

### Webhook

1. Decode the provider envelope and record its identity in `webhook_events`, scoped to the provider. A processed duplicate succeeds without changing payment state. It queues the follow-up again only while the paid order's fulfillment is `not_started` and nothing is being refunded, or while its late-payment recovery is `pending`. Older releases could mark an event processed without queuing its message.
2. Load the attempt by provider and `provider_order_id`. Nexi marks `securityToken` optional: accept a missing token, compare a present one in constant time, and reject a mismatch (including any token for an attempt that was never issued one).
3. Ask the stored provider to verify the payment. Nexi uses `GET /orders/{orderId}`. Only an authoritative verification moves payment state. A lookup that still fails marks the event `failed`. Don't count on Nexi to notify again: the sandbox was seen not to. The 15-minute late-payment sweep, or the 15-minute pass sweep, asks about the order instead (`hasUnsettledNotification`).
4. In one transaction, mark attempt and reservation paid and redeem the claim; then queue `workspace-paid-fulfillment` or `workspace-late-payment-recovery`. A paid pass is delivered as [Pass delivery](#pass-delivery) describes.
5. Mark the event processed last. If the message can't be queued, the event is marked failed and the answer is a 500, so a repeated delivery runs these steps again and queues it. Never mark the event processed before its message is queued.

A checkout referral's invitation claim stores its referrer and code. Every paid transaction that redeems it (including the zero-total internal payment and late-recovery settlement) records the referral attribution through `ReferralInvitationLedger.redeem`, whatever the `referrals` flag says; a conflicting referrer or a cycle keeps the existing graph and never fails the payment. Lock order is in the referrals skill. The paid status page and the zero-total payment action clear the remembered referral-code cookie.

Never store the notification body, token, `customerInfo`, warnings, `additionalData`, or card data.

#### Pass delivery

The Workspace API delivers a paid pass on every host: the Unlimited days, the gift invitation, the receipt and the invoice.

On an ordinary host the request never delivers. `makeRequestPassPurchaseOrderPaymentHandler` (`packages/workspace-backend/src/workers/pass-purchase-order-payment-handler.ts`) queues a `workspace-paid-fulfillment` message and then only reads the order until the worker has recorded the buyer's receipt, so the buyer normally returns to a finished pass. A request that delivered itself would hold the order's advisory lock: interrupting it means waiting for the rollback, and leaving it behind means Cloud Run can take the CPU away while the lock is still held. When the queue takes no message, the request answers at once and the 15-minute pass job delivers.

The queue runs one job at a time. A buyer whose delivery waits behind another job gets the saved payment within the request's time, with the order still listed as being delivered.

One clock bounds all of this (`shared/request-time.ts`):

- `CallerContextLive` starts it before the session lookup. `requireProvenHost` starts it first for the calls it guards, and an inner middleware keeps a running clock.
- Waiting ends 20 seconds after that, because a preview's website gives up on a call after 25 seconds. A payment check may use up the time (the status page allows it 40 of its 60 seconds), so a message still gets one second and payment analytics two.
- `waitWithinRequest` stops waiting without interrupting the work. Give it only work that may stop anywhere, such as a read or a message queued under its own key. Work that takes a lock belongs to a worker.
- Time before the API sees the call, such as the start of a cold instance, is not counted.

Installed previews queue no deliveries. They deliver in the request and stop waiting at the same limit. A delivery that outlasts it can be paused with the order's lock until the next request, which holds up synthetic orders only.

- `consumeWorkerPaidFulfillmentMessage` (`workers/paid-fulfillment-triggers.ts`) looks up a paid order's kind and delivers the pass or fulfills the reservation. A failed pass delivery is redelivered with backoff. The 15-minute pass job finishes anything left.
- Any number of processes may deliver one order at once. Each step takes `WorkspaceLockSections.passPurchaseFulfillment`, reads the stored state again and does only what is missing. A receipt or invitation repeated after a crash carries the same idempotency key.
- The website still delivers the orders listed in an answer's `fulfillments` and then finds nothing left to do. Keep the field until no supported website release reads it.

#### Withdrawal settlement

A withdrawal counts from the moment it is recorded. Settling it sends the receipt and the staff notice and cancels the contract. The answer never depends on that.

On an ordinary host `handOverRecordedWithdrawal` (`packages/workspace-backend/src/features/withdrawal/backend/recorded-withdrawal-hand-off.ts`) passes the work to the worker:

- The request takes over the claim that recording left, queues `RecordedWithdrawal` with that claim, then only reads until the withdrawal is settled, its claim is free again or the request's time ends. The website asks for the same settlement after the answer and finds the claim taken.
- When the queue takes no message, the request puts the recording's claim back. The website then settles, or else the 15-minute schedule.
- The worker (`settleQueued`) starts only if it holds the exact claim in the message, so a late or repeated delivery does nothing. The queue key names the withdrawal and its claim: a new claim gets a new key and a repeat of the same claim doesn't.
- One run has 2 minutes (`queuedSettlementLimit`). Provider timeouts give no useful bound, because an Entry pack cancels several bookings with several requests each. At the limit the run stops, frees its claim and leaves the open steps to the schedule. Finished steps stay finished.

The queue carries both cases of `PaidFulfillmentMessage`, a paid order and a withdrawal. Know its limits:

- It runs one job at a time, so a pass or withdrawal waits for every job ahead of it, and a slow settlement holds up paid reservations for up to 2 minutes. A customer whose job is still waiting gets the recorded payment or withdrawal within the request's time, and the rest follows.
- A worker from before this message drops it as unreadable. The request's claim then blocks the schedule for 10 minutes, so the settlement starts at most about 25 minutes after the withdrawal. Messages that hold only `orderId` read as before.
- The manual preview's worker and the website's own queue route handle paid orders only and leave a withdrawal to the schedule.

Installed previews settle in the request and stop waiting at its limit. A settlement that outlasts it can be paused with its locks until the next request, which holds up synthetic contracts only.

A claim can lapse after 10 minutes while a run that held it still waits for a provider. What protects each effect then:

- Receipt and staff notice: each carries one idempotency key per withdrawal. The provider remembers a key for 24 hours and refuses it when the content changed. After that only the stored sent time prevents a second email.
- Booking cancellation: the reservation has its own cancellation claim. Each write checks that claim, and a booking that Dotypos already reports as cancelled counts as done. Dotypos may still receive the same cancellation twice.
- Credit note: unique indexes allow one per invoice and withdrawal.

#### Reconciliation

Status-page and cleanup reconciliation go through provider payment finalization. After marking an attempt paid, or finding a paid order whose fulfillment is `not_started` or `processing`, it enqueues one `workspace-paid-fulfillment` message with idempotency key `paid-fulfillment:<orderId>`, and fulfills inline only when the enqueue is rejected. An order already in `awaiting_delivery`, `fulfilled`, or `failed` triggers no work from the status page.

A payment step that already saved its result never fails because its follow-up can't be queued: `publishPaymentPublications` logs a refused paid-fulfillment or late-recovery message and leaves it to the 15-minute sweeps. One message gets `requestPublishBudget` (10 seconds) for all its tries on every surface, because the website gives up on a call after 25 seconds. A booking a discount made free is confirmed this way too, so its customer isn't told that it failed. The Nexi webhook is different: it queues the message before it marks the event processed.

## Hold cleanup

Keep abandoned and expired hold cleanup only in the per-reservation scheduled queue task, with the daily cron as recovery. Don't add inline cleanup, sweeps, or terminal-payment cancellation fallbacks. Supersession cancellation is not cleanup.

Hold cleanup, late payment, and agent rotated holds release an unpaid hold through `UnpaidHoldRelease.release({ reservationId, reason })` with reason `hold_expired`, `late_payment`, or `agent_rotated`. The module owns the claim (one per reason), the live-status policy, the Dotypos cancel, the failure marker, the cancelled marker, and what a concurrent finisher means (the per-reason policy table `releasePolicies`); callers pass the reason and act on the outcome. Cleanup claims with `claimCancellation` (including a `cancellation_failed` row) only while the row still carries the hold it was scheduled for (`expectedHold`: Dotypos id and deadline, read under the order's section), or takes over a stale `cancelling` row, then requires live `NEW` (`require_new`) like supersession: it reads the booking and cancels `NEW` conditionally on what it read (`setReservationStatusIfMatches`), so a staff confirm or edit in between wins, finalizes `CANCELLED` locally without a cancel call, and refuses any other status into `cancellation_failed` with `dotypos_cancel_failed`, where the cleanup logs an error and returns `skipped` so the queue acknowledges it. Only the nightly sweep tries such a hold again (see below). A failed status read or cancel marks the row the same way but fails the cleanup, so the queue redelivers and each delivery reads the status again. Late payment also passes the recovery's `originalDotyposReservationId`, because another recovery may already have written a replacement's hold on the row; the module reads and cancels that original hold, never the row's. It reads the row and the live status before it claims, waits out a fresh `cancelling` row, takes over a stale one, and cancels only `NEW`. Agent rotated holds claim with `claimSupersessionCancellation` and require live `NEW` (`require_new`). Each reason's rule is one policy entry and a developer decision; don't change one as part of a refactor.

A claim into `cancelling` is owned by its stamp, the row's `updated_at` at the claim: `markCancelled` and `markCancellationFailed` take it as `claimedAt` and refuse any other, as the administration markers do. Nobody takes over a fresh claim, whatever its reason; a claim older than `staleHoldCancellationAfter` (10 minutes) is taken over only with `takeOverStaleCancellation`, which restamps it, so the interrupted claimant can no longer record an outcome. A release facing a fresh claim returns `HoldCancellationInProgress` with the claim's `staleAt`: late payment retries, and the cleanup queue redelivers at `staleAt` instead of acknowledging, so an interrupted claim is always finished.

Hold cleanup (`cancelOrderHold`, the whole run: due check, provider finalization, release) and late-payment recovery (`recover`, after reading its recovery row) run inside `WorkspaceLockSections.reservationOrder(orderId)` (rank 5). It ranks below every transaction lock they take (referral graph 10, first booking 30, checkout session 40), so none needs a bounded wait. Any later workflow that changes an order's hold or attempt, such as an in-place payment retry, enters the same section first and the customer account section inside it; a transaction lock ranked below 20 taken there still needs the account section's bounded wait. Cleanup's due check (unpaid, due state, same deadline as the message, deadline passed) runs under the section; a hold replaced since the message was scheduled returns `not_due`, which the queue acknowledges as `ignored`. Session supersession keeps its own claim and its atomic `completeSupersessionAndCreateDraft`, and calls the internal `DotyposHoldRelease` step directly with `require_new`. A hold left in Dotypos after the claim moves the row to `cancellation_failed` with the reason's stored code (`dotypos_cancel_failed` or `checkout_supersession_cancel_failed`); never rename those codes. Cleanup's abandonment analytics stay in the cleanup service, on the `released` outcome. Administration cancellation is a separate lifecycle with its own claim and codes.

### Holds Dotypos kept refusing to cancel

An unpaid booking that is still in Dotypos a day after its deadline (`failedHoldReleaseRetryAfter`) is released by the nightly `reservation-holds` sweep, an owner decision. `selectFailedHoldReleases` picks `cancellation_failed` rows, and `cancelling` rows an interrupted run left, and the sweep passes them to the same `cancelOrderHold` as every other hold. Success makes the row `cancelled`, so it no longer needs attention. A definite rejection by Dotypos (`DotyposRejected` with `invalid-request` or `not-found`) ends with `hold_outcome = 'left_for_staff'`, staying `cancellation_failed` and visible to staff without further retries; temporary or unclear failures (`DotyposUnavailable`, `DotyposUncertain`, `DotyposRejected` with `unauthorized` or `invalid-response`, and `DotyposVersionConflict` while still `NEW`) leave `hold_outcome` null so the next night tries again.

- **Never touched:** cancellations staff or the customer asked for, rows with any `hold_outcome` (left for staff, payment unconfirmed; `cancellation_owed` has its own nightly retry), pass days, and any booking that was confirmed or has a payment that is open, was received, or is under review. What staff do in Dotypos is known only there, so the release reads the booking first (next point).
- **Bookings staff took over:** the retry (release reason `failed_release`) keeps a booking that staff confirmed or changed, and stores `hold_outcome = 'left_for_staff'`. The row stays `cancellation_failed` and on the attention list, and no later sweep reads it. `isChangedByStaff` decides by Dotypos's `versionDate`: only a change later than the deadline plus five minutes (`staffChangeMargin`) is staff's, whatever the payment state. Workspace rewrites the note when the customer presses pay, even if no payment is created then, so an earlier change proves nothing, and one staff made isn't noticed. Don't use `isUntouched` here: every booking whose customer pressed pay would count as changed. The clean-up at the deadline keeps its own rule and cancels a changed `NEW` booking.
- **Order:** each try restamps `updated_at` (the admin customer list dates such a booking by its deadline instead), and the list starts with the oldest stamp. It has a batch of its own, so bookings Dotypos always refuses delay neither each other nor the expired holds.
- **Outage:** `DotyposUnavailable` ends the list for that night, as it does for unconfirmed creations. Each list ends on its own.

### Unconfirmed hold creations

A create whose reply was lost can leave a booking in Dotypos that Workspace doesn't know. The row stays in `creating_hold`, keeps the hold deadline and schedules its cleanup. `isUnconfirmedHoldCreation` also counts a `creating_hold` row that is 10 minutes old without a marker, because its process died. Team Tables and pass days have their own claim records and are excluded.

`findUnconfirmedHold` lists the customer's bookings (one request) and matches the order number in the note. Cancelling the wrong booking is worse than leaving one behind, so it acts only on a booking it can prove is its own:

| Dotypos shows | Customer tries again | Hold cleanup, after the deadline |
| --- | --- | --- |
| One untouched `NEW` booking (`versionDate` within a second of `created`; Dotypos stamps them about ten microseconds apart) | Attached and reused | Attached, then released like any expired hold |
| Nothing | Books under a new reservation | Looks again later, `hold_expired` after 24 hours |
| Several active bookings, or a `NEW` one staff changed | Books under a new reservation | `cancellation_failed`, left for staff |
| `CONFIRMED` | Books under a new reservation | Attached, refused by the release, left for staff |
| `CANCELLED` | Books under a new reservation | Row becomes `cancelled`, no Dotypos write |
| Lookup fails | The error is returned, nothing changes | Fails and is redelivered; the nightly sweep passes over it, and stops looking bookings up only on `DotyposUnavailable` |

Never send a second create for an order number whose first create is unresolved. The first booking may still arrive, and two bookings with one number can't be told apart. That is why a retry that finds nothing moves to a new reservation, and the old row stays as the record that lets cleanup cancel a late booking.

Three rules keep concurrent tries and cleanup apart:

- **A request records an outcome only for its own claim.** `claimHoldCreation` returns the claim's stamp (`updated_at`), and release, marker, attach and cancellation recovery all require it. Whoever settles an unconfirmed row requires the stamp it read. When a creator's attach fails, it reads the row first and never cancels a booking the row already carries.
- **Adopting and giving up exclude each other.** Before a try books elsewhere it writes `hold_outcome = 'replaced'` under the stamp it read (`settleUnconfirmedHold`). A marked row is never adopted, only cleaned up, so one order never ends with two live bookings.
- **An unconfirmed row or a replaced draft doesn't use up the attempt's rotation.** `rotateCheckoutSession` allows one rotation per attempt, because the attempt has one session of its own. Past such a row the walk goes to a session named after that row (`after-<reservation id>`), any number of times, and later tries follow the same path even once cleanup has settled the row (`leaveReservationSession`). A creation cleanup found only after the deadline still counts as never held, told by its times, because a failed cancel overwrites its failure code. A session whose unconfirmed creation was cleaned up looks empty, so `readCurrentDraftSession` also follows its latest row when that was never held or was superseded; otherwise another selection would leave the hold in the follow-up session live beside its own. Agent requests keep the ordinary rotation: each repeat derives a new attempt.

A card that fails inside the payment window ends the whole order when no QR payment was started (`PaymentLifecycleRepository.markTerminal`): the claims go back and the hold can be replaced. `reservation_payment_windows.qr_attempt_id` tells whether one was: the reference in the QR code only exists with that attempt, so without it nobody can have paid by QR. With it, only the card attempt ends. `markTerminal` and `admitPublicAttempt` take the same locks in the same order (first booking, then the reservation row), so of a decline and a starting QR payment exactly one sees the other. A `cancelled` card is a customer who left the page, perhaps to pay by QR, so the order stays payable by QR until the window ends. Only Nexi's `CANCELED` maps to it, read from the latest failed operation, because a customer can be declined first and leave afterwards. `VOIDED` maps to `failed`: staff or Nexi gave the money back, not the customer. An attempt still `created` never opened a card page, and the order stays payable by QR too. This relies on the retry refusing every order with a window (`checkout-payment-retry.service.ts`), which the formal model checks.

Nexi's card HPP documents no expiry, so queued cleanup applies a 30-minute abandonment window (`features/checkout/provider-order-abandonment.ts`):

- For an attempt with a provider session, measure from `provider_order_created_at`. Before the cutoff, defer an operation-free order: finalization returns a `ProviderPaymentDeferral` with the cutoff, and the queue redelivers the message then. At or after it, expire locally only if a fresh lookup shows no operations and no authorized or captured amount. Any activity stays pending for reconciliation or an operator. A lookup Nexi doesn't answer (`provider_verification_failed`) fails the cleanup, so the queue asks again until its own deadline.
- An order with activity but no money stops holding its spot 24 hours after `provider_order_created_at` (or the attempt's creation): finalization returns `bank_step_unfinished`, cleanup expires the attempt with `unpaid_outcome = 'bank_step_unfinished'` and releases the hold. The queued message's deadline is over by then, so the daily `reservation-holds` sweep does this. The outcome stays on the attempt, because a failed release overwrites the reservation's, and it makes any later payment refund-only: card and QR payments on both the shared window and an own hold record a late-payment recovery, which releases the hold and then refunds. "No money" fails closed (`isMoneylessNexiPaymentOperation`): every operation must be an authorization or capture that was declined, `PENDING` or `THREEDS_VALIDATED`, and both order totals must be absent or zero. Anything else, such as `AUTHORIZED`, a void, or a missing or unknown result, keeps the hold with `hold_outcome = 'payment_unconfirmed'`, which the admin reservation page shows as a payment that needs review. The checkout status marks such an ended order `paymentUnfinishedAtBankStep`, so the website and app offer to book again instead of a payment retry that would be refused.
- For an attempt still `created` without a security token, measure from creation. If Nexi returns 404 or an empty order, fail it with `nexi_hpp_create_unconfirmed` (only while still `created`) and release its claim before cancelling the hold. Payment activity needs operator review; an inconclusive lookup retries later.

## Late payment recovery

A verified successful payment for an already failed, cancelled, or expired local attempt starts durable recovery in `late_payment_recoveries`. Both triggers share one row: the webhook, and a status refresh whose finalization returns `not_pending` (then `webhook_event_id` is null). Recovery start locks the payment attempt before looking for an existing recovery.

1. **Reuse** the original hold only if the row is still `held`, `reservation_hold_expires_at` is more than `reusableHoldMinimumRemaining` away, no newer checkout reservation exists, and Dotypos reports `NEW` or `CONFIRMED`. Settlement rechecks the deadline under the row lock and throws `OriginalHoldNotReusableError` to continue with release in the same run. Availability treats an unpaid `held` row past its deadline as free (`selectExpiredHoldDotyposReservationIds`), so Dotypos `NEW` alone never proves the slot is still ours.
2. **Release** otherwise: claim a `held`, `hold_expired`, `cancellation_failed`, or 10-minute-stale `cancelling` row, cancel the Dotypos hold unless already `CANCELLED`, and mark it `cancelled`. Dotypos `CONFIRMED` or an unknown status requires review. A failed cancellation records `cancellation_failed` and stays retryable; a fresh `cancelling` claim owned by cleanup is waited on.
3. **Recreate** through normal reservation creation for the immutable accepted reservation and price from the accounting snapshot: ended check, `ensureAvailable`, table assignment, and a new `CONFIRMED` Dotypos reservation marked with the order reference. A replacement found by that marker from an interrupted run is reused. The marker is the note's payment-order line, matched by `noteNamesPaymentOrder` (`features/checkout/backend/reservation/dotypos-reservation.adapter.ts`). Staff read the note, so it is written in `staffLocale` (`shared/backend/staff-locale.ts`, cs-CZ) whatever the checkout locale; the matcher also accepts the English `Payment order: <id>` line that notes written before the Czech note carry, because those reservations can still be active. The note's discount lines name each discount by its `staffLabel`: every discount provider resolves it in `staffLocale` beside the checkout-locale `label`, and the Pay state and accounting snapshot carry it. It stays out of the quote fingerprint, so it never causes `pricing_changed`. Comparisons of accepted and fresh applications (`getCanonicalAppliedDiscount`, `discountEquals`) leave it out too. Pay states and snapshots signed before it existed lack it, and the note falls back to their stored `label`. Payment-attempt creation stores it in `discount_applications.staff_label` beside the guest `label` (null when the accepted application has none); staff-facing reads use `staffLabel ?? label`, and customer-facing reads (account data export, checkout, invoices) keep `label`. Older rows are not backfilled. Because the Pay state seals it, an agent hold's repeat Pay URL changes once across the deploy that added it; the earlier URL still opens.
4. **Settle** atomically to paid, re-redeem the released claim under the same total and per-customer limits as admission, and continue normal fulfillment.

The `workspace-late-payments` cron runs `reconcileLatePayments` every 15 minutes, for payments whose notification or queue message was lost. Its three steps run independently, and a failed one fails the run without stopping the others:

- **Unreported card payments.** It asks Nexi again about card attempts that ended failed, cancelled or expired, including shared-window attempts, from 10 minutes after they ended until 7 days after their creation: hourly on the first day, then every 6 hours, at most 10 per run. `claimChecks` stamps `payment_attempts.refund_checked_at` before the read, so concurrent runs never ask twice. A settled payment goes through the same late-payment verification as the status page. When Nexi holds money that can't pay the order, `recordUnsettledMoney` marks the attempt in `last_provider_status` (`unsettled-provider-money.ts`: `workspace_money_not_captured`, `workspace_payment_mismatch` or `workspace_payment_partly_refunded`) and leaves `failure_code` alone, because that decides retries and refunds. A marked attempt stays due hourly whatever its age, and the mark goes once Nexi shows nothing held: the authorization was voided, or `moneyReturned` says that successful refunds and voids cover what was captured. An amount Nexi leaves out counts as not returned.
- **Open card payments nobody follows up**, in the same step and batch: the notification is over 2 minutes old and not processed, or the hold ran out over 10 minutes ago. They settle through `finalizePendingProviderPayment`, as a status refresh does. A notification newer than the last check makes any attempt due at once, and an attempt Nexi didn't answer for is due again on the next run (`returnCheck`).
- Pass payments belong to the 15-minute pass job instead (`passes/backend/pass-purchase-reconciliation.ts`, `pass-payment-check.ts`). That job also releases Unlimited days, finishes day and table moves, closes expired Team Table holds and completes pass changes; its steps run independently in the same way. It asks about an ended pass payment only when its notification never settled, and hourly while staff have to settle its money. Before it resumes an interrupted Unlimited recovery it records any refund Nexi made since, so the pass is not granted. A partial refund, or one whose amount Nexi does not state, requires the full refund (`requireFullPassRefund`), so staff return the rest. A partial refund found after the order was paid still activates the pass (`checkUnlimitedActivation`).
- **Stalled recoveries.** It queues recoveries that stayed `pending`, or whose `processing` claim went stale, for over 2 minutes. The key carries the hour (`late-payment-recovery:<id>:requeued:<hour>`), because Cloud Tasks drops a repeated task name for 24 hours. The recovery's own claim makes an extra message harmless.
- **Late QR transfers.** It wakes the Fio poller with `lateTransfers` for accounts with an unpaid QR payment whose window ended in the last 7 days, at most hourly. The poller reads statements only while there is such demand and stops once it has caught up with today.

Nexi keeps a refunded payment's capture `EXECUTED`, so `summarizeKeptNexiMoney` (`packages/nexi/src/payment-operations.ts`) decides what is left of a payment, below every path that reads one: status page, notification, cleanup, the late-payment job and passes. `kept` is a success, `returned` a failure, `partly_returned` stays pending for staff. Whatever can't be told apart, such as a void that may belong to either of two payments, reads as `partly_returned`. Never read an operation's result as "paid" beside it. A payment operation's own `REFUNDED` means "Full or partial amount refunded", so only the refund operations' amounts say how much went back; without them the payment reads as `partly_returned` and no amount is recorded.

A recovery checks the money itself (`LatePaymentMoneyService`), because staff can refund while it waits: once before the claim, where no answer means retry, and once right before it settles with the reused hold or the replacement, where no answer keeps the first one. When the money isn't kept, it releases the hold, cancels any replacement, and records the refund as done (`returned`), as still owed in full (`partly_returned`, until Nexi reports the rest), or as a review (`unconfirmed`).

`LatePaymentRecoveryRepository.isReplaced` is the one place that decides whether the customer's other booking turns a late payment into a refund. A booking cancelled as `checkout_superseded` counts as replaced for good, also when its replacement failed or lapsed, so a failed edit refunds late money instead of booking the old order again. Only `claimSupersessionCancellation` sets that cause; keep it for a customer's own replacement. Any other booking is replaced by a newer active one in the same checkout session, or by one the same agent client made after the recovery released the hold. Don't look for a replacement among the customer's other bookings: they may be separate. `completeWithReplacement` rechecks it under the row lock.

`resolvePaymentOutcomeStatus` returns `pending` while any operation on the order may still hold money, even when another try on the same page was declined, so a declined try never ends an attempt that has an authorized one.

A late payment on an attempt that is no longer the order's active attempt (`late_payment_superseded_attempt`) is refunded before any hold work, and settlement lets a non-active attempt settle only as `refund_required` without touching the reservation, so the newer attempt and its hold stay as they are. Nexi can't cancel an unpaid hosted page (its cancel endpoint takes capture operations only), so this refund is the only protection against a payment on an earlier page.

Require a refund only when the reservation can't be provided: `WorkspaceTableUnavailableError`, `TableAssignmentUnavailableError`, ended interval, missing snapshot, newer checkout reservation, superseded attempt, staff cancellation or customer withdrawal (`cancellation_cause` `operator` or `customer_withdrawal`), unredeemable claim, or an attempt that cleanup ended with `bank_step_unfinished`. Release the hold before settling the refund, because cleanup never selects a paid row. Ambiguous provider state requires operator review. Settlement keeps an already recorded `refunded` state and the attempt's previous `last_webhook_event_id` when the recovery has none.

Operator force-cancellation marks the active pending attempt cancelled and releases its claim first. Its stable failure reason stops recovery from recreating the booking; a later settlement requires a refund.

## Refunds

Operators refund in the Nexi back office, never through Workspace.

- Reconcile by re-reading `GET /orders/{orderId}`; never trust a notification body. Count `REFUND` operations with result `EXECUTED`, `REFUNDED`, or `VOIDED` (a pre-settlement back-office refund appears as `VOIDED`). Failed, pending, and unknown results don't count.
- Any counted refund, full or partial, moves the attempt to `refunded` with the summed amount (`refunded_amount_value`) and latest time (`refunded_at`). The recorded total only grows; a smaller or equal total is `unchanged`, and a non-paid or non-Nexi attempt is `not_applicable`. A refund recorded on a `not_required` attempt is kept.
- `verifyPaymentOutcome` ignores refund operations, so a refunded order still verifies as paid and never reaches failure or late-payment paths. A refund notification never reruns the paid transition or fulfillment.
- The hourly `/api/cron/workspace/payment-refunds` batch is the primary path. Production has received no notification for back-office refunds, though the webhook records one if it arrives.

The batch claims `required` attempts of any age plus paid Nexi attempts from the last 30 days that are `not_required` or partly refunded. It takes attempts not checked in 6 hours, never-checked first, then least recently checked (`refund_checked_at`), across both groups, and stamps every claim whatever Nexi returns, so no group starves.

The budget arithmetic is documented in the route and service. Keep these rules when you change it:

- Claim each attempt just before its lookup, and start a lookup only while one exhausting every retry (`getNexiRequestWorstCaseDuration`) still fits the budget; recheck after the claim. `releaseRefundCheck` restores the previous `refund_checked_at` only while the stamp is still this claim's.
- At the budget, interrupt all workers and release their claims with a bounded wait. Effect SQL runs connection acquisition, BEGIN, and COMMIT or ROLLBACK uninterruptibly, so `refundBatchOverrunWorstCase` derives the possible overrun from `databasePoolTimeouts`. The budget is `maxDuration` minus that overrun minus headroom.
- Lock the batch in its own `select … for update skip locked` and stamp it by ID in the same transaction. An `update … where id in (select … limit n for update skip locked)` can claim more than `n` rows, because Postgres re-runs the subquery per updated row and each run skips the rows already updated.

## Administrator restore

`ReservationRestorationService.restore` (in `features/administration`, reached as `ReservationAdministrationService.restore`) confirms an operator-cancelled reservation again. It adds no reservation state: the row goes straight from `cancelled` back to `confirmed`, keeping its confirmation, payment and fulfillment facts and clearing `cancellation_cause`, so a later cancellation records its own. Payment retry never meets a restorable row: it refuses paid reservations, and attaches only `hold_expired` or `payment_retry` cancellations. Forced cancellation of a pending payment, the only admin cancellation that releases a referral invitation or promotion claim, leaves the payment unpaid, so no restorable reservation has a released claim.

Policy:

- Only `canRestoreReservation` rows: `cancelled` with `cancellation_cause` `operator` (or null, from before causes were recorded), paid, confirmed, with a finished cancellation (`reservation_cancelled_at`), no hold expiry, no failure code, a Dotypos ID, and no other active reservation in the checkout session. Unpaid, expired and superseded holds stay cancelled.
- A `required` refund Nexi never recorded is no longer owed, so the restore moves it to `not_required`. A refund Nexi recorded stays as it is, and the operator must acknowledge it (`refund_acknowledgement_required` carries the amount and full or partial coverage).
- Dotypos must still hold the cancelled booking Workspace created: the expected booking comes from `getRestorationBooking`, and `restoreCancelledReservation` refuses anything else. A `NEW` or missing record, or a changed booking, is `changed_in_dotypos`. The expected booking is the creation-time booking: the customer from Workspace, the table from the record (Workspace stores none), and the bounds and seats rebuilt from the row, its stored details and the paid attempt's accounting snapshot. An open-space booking matches any span of the booked day that `holdsOpenSpaceDay` accepts, so opening hours that changed since don't refuse it, and the restore keeps the held span. Without a snapshot, it compares what the row and stored details determine, takes the rest from the record, and logs a warning.
- A reservation that hasn't ended needs its table free (`getAssignedTableAvailability`) and access that can be reissued (`getRestoredReservationAccess`): an `expired`, `pending` or `failed` grant, or none, reissues, because Workspace knows of no live code for it; a grant that may still hold one is `access_uncertain`. An ended reservation skips both and gets no access.
- An Entry pack booking takes back the entry its cancellation returned (`retakeReturnedEntryPackClaim`), under the same checks as a new booking; if it can't, the restore is refused as `entry_unavailable`. A `consumed` claim (cancelled after the booked day, or before entries were returned) needs nothing.
- The customer email goes only when the operator asks and the cancellation email was recorded as sent (`cancellation_email_sent_at`); without that record the result is `not_available`.

Ordering. Never call a provider inside a transaction:

1. Plain preflight reads: the row, the session's current reservation, the live Dotypos record (`getReservationWithoutCustomer`, never a cached record), the booking and held span, the access grant and plan.
2. `reconcileReservationRefunds` asks Nexi about every attempt still awaiting a refund, then the refund acknowledgement check.
3. The returned Entry pack entry (`checkReleasedEntryPackClaim`), table availability, then `restoreCancelledReservation` (`Restored` or `AlreadyConfirmed`).
4. One `WorkspaceDatabase.transaction`: `prepareRestoredAccess` (grant row first), `markAdministrationRestored` (the CAS re-asserts every restore predicate and the cancellation instant the restore read, keeps `cancellation_email_sent_at` only when the operator asked for the email, and moves `required` refunds to `not_required`), the returned entry, the refund acknowledgement check again on the attempts read after the flip, and `retractCancellationEvent`. Lock order: grant, reservation, payment attempts, Entry pack holder, account and pack, customer events (skipped, never awaited).
5. After commit: `issueRestoredAccess` when the plan was `issue` (a failure reports `failed`; the administration access retry accepts the `pending` or `failed` grant), then the restoration email. Once it is sent, `settleOwedRestorationEmail` clears `cancellation_email_sent_at`.
6. `ReservationAdministrationService.restore` then issues the replacement of the invoice cancelled with the reservation, or, for a finished booking that never got one, the invoice its payment asked for.

Recovery:

- A confirmed row whose cancellation was recorded (`findLastCancelledAt`) with Dotypos still `CONFIRMED` for the same customer is a finished restore, also after staff moved the booking. A retry reports `already_confirmed` and settles only what is still owed: the restoration email and the invoice.
- The restoration email is owed while a `confirmed` row keeps a `cancellation_email_sent_at` later than its `reservation_confirmed_at` (`isRestorationEmailOwed`). The second condition leaves out a late payment that confirmed the booking after its cancellation email. A retry with `sendRestorationEmail` sends it, one with `declineOwedRestorationEmail` ends it unsent, and one with neither leaves it owed, because released `dhw` binaries send `sendRestorationEmail: false` unless told otherwise. A new cancellation ends it too.
- An owed email repeats the first attempt's idempotency key and content, so a send that was accepted but not recorded isn't mailed twice within the provider's 24 hours. Resend can't be asked about a key later, so `restorationEmailDeliveryReports` covers the time after: a delivered report for the booking's latest cancellation (the `cancelledAtMicroseconds` tag) settles the email whose record was lost. Until that report arrives, or if it never does, the email still shows as owed. `retookReturnedEntry` works out again whether the restore took an Entry pack entry back.
- A crash after the Dotypos write leaves the row cancelled and Dotypos `CONFIRMED`; a retry passes the same checks, gets `AlreadyConfirmed`, and completes.
- Whenever the finalize transaction rolls back (`access_uncertain`, a refund recorded since the check, a lost CAS, `WorkspaceReservationSessionTakenError`, or a failed write), the restore rereads the row. A `confirmed` row that passes the finished-restore check above was finished by a concurrent restore: it reports `already_confirmed` and sends nothing. This covers a losing restore that planned access before the winner's grant committed and saw it as `access_uncertain`. Otherwise the original refusal stands, and a lost CAS is refused as the row now stands.
- When another reservation took the checkout session after this restore's Dotypos write (`Restored`, then `WorkspaceReservationSessionTakenError` from the partial unique active-session index), the restore cancels the Dotypos reservation again only while the reread row is still `cancelled` with the `reservation_cancelled_at` the preflight read and `findCurrentByCheckoutSessionKey` returns another row; `cancelReservation` is unconditional by id, so a later restore's booking must not be cancelled. Then it refuses `superseded`, and a failed cancel is logged for an operator. When the reread shows anything else, or fails, it skips the cancel, logs the mismatch and refuses `superseded`. A restore that found Dotypos already `CONFIRMED` (`AlreadyConfirmed`) made no write, so it never cancels; it logs the mismatch and refuses `superseded`. A preflight `superseded` refusal never writes to Dotypos.
- `entry_unavailable` after this restore's own Dotypos write cancels it again too, while the reread row is still the same cancellation. No other restore can have confirmed the booking meanwhile: each holds the pack's `passPurchaseFulfillment` section until it settles.
- Reasons map to codes: `not_found`; `not_restorable` (operator must change something); `restoration_failed` (`refund_check_failed`, `dotypos_failed`, `details_unavailable`, `record_failed`: retry).

Known limitations:

- The compensation fence narrows the race but doesn't close it: a successor cancelled and a concurrent restore finalized between the reread and the cancel still loses its Dotypos booking. Closing it needs a lock in `db/workspace-locks.ts` held across the reread and the cancel, which the restore doesn't take.
- Any other refusal after the Dotypos write leaves Dotypos `CONFIRMED` while Workspace keeps the row cancelled. The restore doesn't compensate it; it logs an error with the reservation ID, the refusal reason and "Dotypos confirmed, Workspace cancelled". Recovery by reason:
  - A refund recorded since the check (`refund_acknowledgement_required`): retry with the acknowledgement. Dotypos answers `AlreadyConfirmed` and the restore completes.
  - `access_uncertain`: an operator reconciles the grant, then retries.
  - A CAS lost to a newer cancellation: an operator decides; they may cancel the reservation in Dotypos directly.
  - `restoration_failed` reasons (`record_failed`, `details_unavailable`): retry.
- A refund Nexi records after the finalize read its attempts is a refund after the restore; the refund batch records it as usual.
- Nothing retries an owed restoration email by itself; staff send or decline it. A cancellation that wins between the restore's commit and the email send can still get the restoration email.

## Fulfillment

Paid fulfillment confirms the Dotypos reservation, issues the access PIN ([reservation-access.md](reservation-access.md)), and sends the customer confirmation with a protected access link, never the PIN.

`ReservationFulfillment` is the module's interface: `run(orderId)` performs a paid-fulfillment run and stays policy-free (callers choose inline or enqueue), and `recordDelivery(report)` applies a decoded customer confirmation delivery report. The delivery report ingress verifies the Resend request, ignores reports about another deployment's emails, and routes each report by the email's kind (`customerAccessEmailKind`, declared beside the sender). The customer access handler builds that report from the decoded kind metadata and maps its outcome to the webhook response; emails of kinds without a handler, such as the author confirmation and the internal notification, are ignored. The queue consumer and the stalled-run cron are the module's trigger adapters; routes use them through `paid-fulfillment-triggers.ts` and never see the ledger. The customer confirmation's idempotency keys come from `customer-email-idempotency-key.ts`; the email service only sends the key it is given.

`FulfillmentLedger` (`features/checkout/backend/fulfillment/fulfillment-ledger.repository.ts`) owns the fulfillment-state and delivery-generation writes. Keep it internal to the fulfillment module: no barrel export and no port, because its Postgres suites run against the test database. The held-to-confirmed transition and its booked customer event stay in the reservation repository.

- Fence invariant: completion (`markFulfilled`) and failure fence on fulfillment state alone, not on the claim, so a reclaimed stalled run can still settle the order. Change it only together with the invoice delivery lease's fence.
- Completion: every path that completes an order runs one step inside `ReservationFulfillment`, in this order: the ledger transition into `fulfilled`, the `reservation fulfilled` capture, then `ReservationInvoiceService.issueAfterFulfillment`. The paths are acceptance (outside production or a Console send), a delivered report, and a run or report that finds the order already `fulfilled`, which retries the invoice alone. Each path keeps its own invoice span and error: `workspacePaidFulfillment.processReservationInvoice` with `WorkspacePaidFulfillmentError` for runs, `resendWebhook.processReservationInvoice` with `ReservationDeliveryReportError` for reports.
- Exactly once per transition: only the transition that moved the order captures `reservation fulfilled`. `markFulfilled` fails unless it moved the order and `markCustomerEmailDeliveryFulfilled` returns null unless it did, so a redelivered report, a queue redelivery, a reclaimed run that lost the state fence, and an invoice retry never capture again. Two limits: a crash between the transition and the capture loses the event (at most once), and an order that goes `fulfilled -> failed` (a strictly newer bounce) `-> fulfilled` captures on each move into `fulfilled`.
- Every completion path emits `reservation fulfilled`, including preview and Console acceptance and production `EMAIL_TEST_DOMAIN` customers (developer decision, 2026-11-09). Before that, only a production delivered report emitted it. Preview and development captures reach the shared PostHog project tagged with their `deployment.environment.name` (`deskohub-workspace-account` skill, `references/posthog-identity-privacy.md`), and the administration's reservation history reads only the current environment's events.

- Recovery reclaims a stale `processing` claim after `PAID_FULFILLMENT_PROCESSING_RETRY_AFTER_MS` but never reclaims `awaiting_delivery`.
- The queue consumer classifies each run from the persisted state the claim reads (`findPaidFulfillmentProgress`). It backs off while the claim can still take the order or fulfillment can still progress: `not_started`, `processing`, or `failed` on a held or confirmed reservation (the claim retakes `failed`, and the cron skips it, so only redelivery retries it), a `pending` or `processing` late-payment recovery, or a failed invoice. It acknowledges what no redelivery can change: a missing, unpaid, or cancelled order, a `fulfilled` or `awaiting_delivery` fulfillment, or a late payment that ended `refund_required` or `review_required`. Any other paid state logs an error and keeps backing off. The paid-fulfillment cron runs every 15 minutes and covers orders stuck there over five minutes outside unrecovered late-payment recovery; re-enqueueing can't, because the per-order idempotency key dedupes it. The cron takes the least recently updated orders first, and a claim bumps `updatedAt`, so a repeatedly failing order rotates behind untried ones.

### Email delivery

Private-office and Team Table guest emails are separate from fulfillment and the booker's notices. Confirmation, cancellation and restoration record invitee notices in their reservation transaction. The `reservation-invitee-notices` cron runs every 15 minutes and re-reads the vendor reservation and opens the recipient address at dispatch. Manual resend marks a pending invitation as explicitly requested under the same notice lock the cron uses, keeping its provider key. Once the resend cooldown has elapsed, it creates an explicit notice, with a new provider key, unless an invitation for the current booking state is still pending. An invitation closed as uncertain doesn't block it: the guest may get a second copy, but a send is never reported as accepted without proof. Automatic invitations stop at the booking end. An explicit resend, including one recovered by the cron, remains eligible after the end while the office booking is paid and confirmed and the invitee address is retained. The send count and cooldown timestamp are recorded in the same transaction that settles acceptance.

Before sending, the worker stores the first request timestamp and a keyed fingerprint of the exact provider request. Definite refusals of a fresh request clear these fields for later retry. An unresolved Resend request keeps the same key, provider binding and payload and can replay for up to 23 hours and 59 minutes. Console cannot replay an unresolved request. A changed request, an expired window or a newer booking transition closes the notice with a reason in `reservation_invitee_notices.uncertainty`. The cron reports attempts it closes as uncertain separately from accepted sends. A closed notice is never dispatched again; only a deliberate resend, as a new notice, follows it. The ledger holds no email content, addresses or access tokens, and invitee address retention also removes its notices.

Once the booking is withdrawn (`isWithdrawnReservation`), the worker closes every notice except `cancellation` without sending it: unsent ones settle, and one that may already be out closes as `not-replayable`. The finished cancellation then records its own notice.

`recordReservationInviteeNotices` asks one question for every booking transition: does the invitee have an earlier notice whose `request_started_at` is set, so that an email was sent or may be out? If so, they get a cancellation (by staff or by withdrawal) or a restoration notice. An invitee whose invitation was never sent, or was definitely refused, gets nothing on a cancellation and a first `invitation` on a restoration. Like any automatic invitation, it isn't sent after the booking end.

The restoration email links to the invitee's access page while the booking has time left. It says a new PIN was issued only if a fresh grant had been issued before the first delivery attempt.


In production, when the provider accepts the customer send, record its non-PII delivery ID in `active_customer_email_delivery_id` and move to `awaiting_delivery`. A delivery webhook applies only when its email ID matches the recorded ID and its event time is strictly newer than the timestamp guarding the current outcome; older or equal events are no-ops.

Outside production, and whenever Console accepted the send (an `EMAIL_TEST_DOMAIN` customer; Console never reports delivery), fulfillment completes on acceptance. Protected preview deployments can't receive provider callbacks reliably. The internal notification is best effort; a test-recipient customer's copy goes to the synthetic internal mailbox, and outside production its subject carries `[TESTING]`.

- `active_customer_email_delivery_locale` pins the locale for one confirmation generation: set only while null, before the first send, and cleared when the accepted delivery ID is recorded.
- Retrying a delivery failure keeps the failed send's ID while fulfillment is reclaimed into `processing`; the ID marks the recovery generation. The recovery send derives its idempotency key from that ID, so the provider can't replay the bounced send, and the key stays stable across retries of the same recovery. Each accepted send replaces the stored ID and starts a new generation. Initial sends use the reservation-and-category key.
- When an active author booked for another customer (`isCustomerOwnAuthor` is false), the paid flow also sends the author's login email a confirmation after the customer send is accepted, in `author.locale` or the reservation locale. It links only the token-free status page, which the author's session authorizes; never the access or invoice link. It is best effort: an author read or send failure logs a fixed code and never touches fulfillment state or delivery columns. It goes out only with the first customer delivery generation (no `active_customer_email_delivery_id` yet); a recovery delivery after a bounce re-sends the customer email alone. Its key, `workspace-reservation-author-confirmation-{reservationId}`, holds across retries of that generation, so the provider collapses repeats, and its category tag keeps the Resend webhook ignoring it as `unknown_email_delivery`.
- Administrator notices, the cancellation and the restoration email (`WorkspaceReservationEmailService.sendCancellationEmail` and `sendRestorationEmail`), go to the reservation customer in the language `createCustomerEmailLocaleResolver` picks, with the category tags `workspace-reservation-cancellation` and `workspace-reservation-restoration`, source `workspace-reservation-administration`, and the Workspace and Dotypos reservation IDs. A reservation can be cancelled and restored repeatedly, so their idempotency key is the category, the reservation and the recorded `reservation_cancelled_at` (a restoration uses that of the cancellation it undoes): a retry keeps the key, a new cancellation gets a new one. They have no email kind or delivery-report handler, so `sent` means only that the provider accepted the send. Neither carries the PIN. The restoration states nothing about payment or refunds; it links the access page only when the restoration issued a new access code, using the confirmation's protected access link in the email language: the link's token and canonical path are locale-bound, so it can't use the locale-agnostic site URL form.
