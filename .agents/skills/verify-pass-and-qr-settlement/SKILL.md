---
name: verify-pass-and-qr-settlement
description: Workspace Fio QR bank transfer settlement, recordMovement, claimMovement, dispatchSettlement, retryPendingDispatch, recordVerifiedQrPayment, amount mismatch, duplicate Fio movement, fio_payment_settlements disposition, entry pack payment, pass purchase fulfillment, pass-purchase-reconciliation, provider cutoff, recoverEntryPack, exactly-once pass issuance, TLA+, TLC, statechart.
---

# Verify QR settlement and entry-pack purchases

From the repository root, run:

```sh
packages/workspace-backend/formal/pass-and-qr-settlement/verify.sh
```

Install the repository dependencies first. A fresh worktree also needs the generated i18n messages (`bun run i18n:compile` and `bun run i18n:compile:administration` in `packages/i18n`) and the Igloohome client (`bun run generate` in `packages/igloohome`), or the tests fail to import them. Point `WORKSPACE_TEST_DATABASE_URL` at a disposable Postgres. Without it, the Postgres suites skip and the runner warns that they did. Those suites hold the settlement decisions, so a run without them misses most code breaks.

The runner first runs the targeted Fio and entry-pack tests with the Workspace `test` script. It then runs the bounded TLA+ model with TLC on Java. It checks the rules that hold, one deliberate fault per rule, and the recorded findings. When `TLA2TOOLS` is unset, it downloads a pinned TLC jar and checks its checksum. The model has 17,702 states. The tests and the 17 TLC runs take a few minutes together, most of it in the two runs of the faithful model.

With no open findings, the runner ends with `Model checking completed. No error has been found.` and exits 0. While findings are open, the runner prints each finding's trace and ends with `Open findings on the faithful model: ...`, then exits 1. That ending means the code still matches the sync commit. Any other failure is new:

- a failing test;
- `A rule outside the recorded findings breaks`;
- `Expected <fault> to violate <rule>`;
- `Finding <rule> no longer reproduces`.

Use /statechart to read each shortest counterexample in plain words, and to regenerate the chart from the tracked model, config and view. Keep its output in a scratch directory. The model is larger than the chart budget, so the chart shows only the bug paths.

## Coverage

Code sync commit `4498c7a68f1c420265279571c1d6569083ef0ad5`.

Paths are under `packages/workspace-backend/src/features/` unless they start with `apps/`.

QR bank transfer, which Fio settles. It applies only to public reservations.

- `checkout/backend/payment/fio-payment-settlement.service.ts`: `recordMovement`, `claimSettlement`, `dispatchSettlement`, `retryPendingDispatch` and `compareAmount`.
- `checkout/backend/repositories/fio-payment-settlement.repository.ts`: `claimMovement`, `settleExactCredit`, `resolveFioRecoverySettlement`, `listPendingDispatch`, `pendingFioRefundCondition`, `listForOrder`, `listForStaff` and `markManualRefunded`.
- `reservation/backend/workspace-reservation.repository.ts`: `updateWinningFioRefundDisposition`, which cancellation and restoration call.
- `checkout/backend/repositories/qr-payment.repository.ts`: `findByReference`, with `hasPayableAttempts` and `mayReceiveLateTransfer`, which gate polling.
- `checkout/backend/repositories/payment-lifecycle.repository.ts`: `recordVerifiedQrPayment`, `admitLatePublicSettlement`, `canRecoverPublicReservation`, the window branch of `markPaid` with `requireCardSettlementRefund`, and `expirePublicPaymentWindow`.
- `checkout/backend/fio/fio-account-poller.service.ts`: `consume` and `readAndIngest`, plus the `hasDemand` gate in claim and finish. A late-transfer job from the five-minute `checkout/backend/payment/late-payment-reconciliation.ts`, woken by `late-transfer-poll-wake.ts` beside it, also polls after the payment window. Coverage moves only after every movement succeeds.
- `checkout/backend/payment/late-payment-recovery.service.ts` decides the outcome of a late payment. `checkout/backend/repositories/late-payment-recovery.repository.ts` settles it and moves the Fio row to `winner`, `refund_required` or `review_required` through `resolveFioRecoverySettlement`.
- `checkout/backend/fulfillment/paid-fulfillment-reconciliation.ts` is the five-minute fulfillment backstop. It selects orders through `selectStalledPaidFulfillments` in `checkout/backend/fulfillment/fulfillment-ledger.repository.ts`.

Entry pack paid by Nexi card.

- `passes/backend/entry-pack-order-payment-handler.ts`:
  - the retry guard in `admit`;
  - `markPaid` and `markTerminal`;
  - `recoverEntryPack`, `recordLateCapture` and `startRecovery`.
- `passes/backend/entry-pack-settlement.ts` `settlePassPurchase` activates or voids the pass.
- `passes/backend/entry-pack-purchase.ts` `readEntryPackPaymentRetry` and `payForEntryPack` offer "Try payment again" only after `confirmed_unpaid` (`checkout/backend/payment/late-payment-verification.service.ts`).
- `passes/backend/pass-purchase-reconciliation.ts` selects expired and unfulfilled orders and calls `finalizePendingProviderPayment` in `checkout/backend/payment/provider-payment-finalization.service.ts`. There, `resolvePendingProviderOrder` returns `abandoned` for no Nexi activity past the cutoff, which ends the attempt. A Nexi success or failure the sweep finds goes through `markVerifiedPaymentPaid` or `markVerifiedPaymentTerminal`, the same handler calls a notification makes, and the model leaves both to the notification. It also selects ended payments whose notification never settled, active or superseded, through `isEndedPaymentCheckDue`.
- `passes/backend/pass-payment-check.ts` `checkPassPayment` asks Nexi about such a payment. A captured one starts recovery through the same handler call a notification makes. Money only staff can settle is recorded for the pass's admin page. A failed lookup records nothing, so the next run asks again.
- `passes/backend/pass-purchase-fulfillment.ts` `fulfillBuyer` sends the confirmation, then records `awaiting_delivery`, then invoices.
- `passes/backend/entry-pack-purchase-email.tsx` sets the `entry-pack-purchase:<order>` idempotency key.
- `checkout/backend/payment/payment-webhook-processor.ts` (`processNotification`, `isAlreadyProcessed`, `resumeFollowUp`, `applyVerifiedOutcome`, `markPaidAndFulfill`, `startLatePaymentRecovery`, `markPaymentTerminal`) and `checkout/backend/repositories/webhook-event.repository.ts` `claimRetry` route a Nexi notification.

The runner's tests sit under `apps/deskohub-workspace/features/`:

- Fio movements, the poller, settlement, the late-recovery queue, the paid-fulfillment queue, the Fio refund action, and cancelling and restoring a reservation;
- entry-pack purchase and status, and what the job makes of each state of a pass's money, for Entry packs and Unlimited passes.

`packages/workspace-backend/formal/pass-and-qr-settlement/PassAndQrSettlement.tla` models one order. It is either a QR reservation with two credits and the window's card, or an entry pack with its first card attempt and one retry. Each action comment names the code it stands for.

## Rules and counterexamples

| Rule | Promise | Deliberate fault |
| --- | --- | --- |
| `QrOneCreditKept` | A reservation keeps at most one payment, card or QR. A card captured after a QR win, and a QR credit after a card win, are marked for refund. | A second exact credit on a paid QR attempt is kept: the `lastProviderOperationId` check is dropped. |
| `QrCreditDecidedOnce` | Each Fio movement reaches one payment decision, however often it is polled. | The movement claim has no unique key, so a repeated poll decides again. |
| `QrExactCreditHasExit` | Every exact credit to the order's reference is kept, in late-payment recovery, or listed for refund. | A second exact credit on a paid order stays a discrepancy. |
| `QrCreditHasExit` | Each observed positive linked credit has an exit. Amount and currency mismatches must be available for manual refund. | `hideMismatchedCredit` excludes linked discrepancies from manual refunds. |
| `QrReviewedCreditReturnable` | Once the reservation of a credit under review is cancelled, by the recovery itself or by staff, staff can record the credit's refund. | `leaveReviewOnCancel`: cancellation leaves the credit under review, and the refund predicate ignores it. Either guard alone keeps the rule. |
| `QrKeptCreditFulfilled` | A kept credit gets paid fulfillment queued. | A failed dispatch acknowledges the poll, and the paid-fulfillment cron skips the order. |
| `QrLateCreditResolves` | A late credit's recovery ends: recovered, refunded or left to a staff review. | A failed dispatch acknowledges the poll, so the recovery is never queued. |
| `PackOnePaymentKept` | An entry pack keeps at most one card payment. Every other capture is marked for refund. | A late capture on a superseded attempt is kept. Superseded attempts need a retry, which Nexi doesn't offer today, so this guards the code for a provider that does. |
| `PackActivePassKept` | An active pass always rests on the order's kept payment. | Recovery skips the paid-attempt check. A second concurrent delivery then marks the kept payment for refund while the pass stays active. |
| `PackActivatedOnce` | The pass is activated once. | `markPaid` re-runs the settlement for an attempt that is already paid, and `settlePassPurchase` drops its status guard. A second concurrent delivery activates again. Both guards must fail together. |
| `PackConfirmedOnce` | The buyer gets one purchase confirmation. | The confirmation is sent without its idempotency key. A run that dies after sending sends it again. |
| `PackPaidDelivered` | A paid entry pack is eventually fulfilled. | The sweep skips `awaiting_delivery`, so an unconfirmed invoice delivery is never retried. |
| `PackCaptureResolves` | Every captured card payment ends kept or marked for refund. | A refused `markPaid` accepts the notification. The sweep ends the attempt between the processor's read and `markPaid`, and the capture is lost. A second fault, `sweepSkipsEndedPayment`, leaves out ended payments: Nexi doesn't answer the lookup of a later card on an ended page, and the capture is lost. |
| `CHECK_DEADLOCK` | Every unfinished state can move. Finished states have the explicit `Done` action. | Removing `Done`. |

## Findings at the sync commit

None open. Checked and closed at the sync commit:

- `QrReviewedCreditReturnable`. The old model left the `review_required` outcome out, and nothing could ever close such a credit. Cancellation now moves it to `refund_required`, and `pendingFioRefundCondition` covers one whose reservation already ended. Staff can't record the refund while the reservation stands, because the reservation would then stand without a payment. The Postgres tests cover both, a cancellation racing the recording, and a restoration.
- A recovery run that dies after claiming, once its Cloud Task expires. `listPendingDispatch` queued only `pending` recoveries, and cancellation refuses while one is `processing`, so the credit was stuck. It now queues `processing` ones too, on the next QR activity. The model folds the claim into the run and doesn't show this. A Postgres test does.
- `QrCreditHasExit`, #1893. The old model treated every linked discrepancy as stranded. Staff now see positive linked mismatches in the refund queue and can record a full manual refund. `ManualRefundAvailable` models the shared queue and completion predicate. `wrong` covers short, excess and wrong-currency credits. The Postgres tests check exclusions, pagination, receipt evidence, concurrent completion, the first timestamp, and isolation from a legitimate payment’s partial refund target.
- A duplicate or overlapping poll of one movement. The unique claim returns the stored row without a new decision, and dispatch repeats under deduplicated queue names.
- A second exact credit, or a QR credit after the card won. It is `refund_required` and appears on the staff refund queue. A card captured after a QR win goes to `requireCardSettlementRefund`. A late card on an unpaid reservation starts recovery unless another attempt already holds one, and then it is refunded too.
- A crash between the movement's commit and its dispatch. The poll delivery fails and keeps coverage. Cloud Tasks redelivers it, and the re-read or `retryPendingDispatch` dispatches again. Winners also have the daily backstop.
- An entry pack's provider cutoff race. The sweep sees no Nexi activity, the buyer then pays, and the sweep ends the attempt. Or the sweep ends it between the processor's read and `markPaid`. Either way the refusal becomes HTTP 500, and a redelivery or the sweep reads the ended attempt and recovers it, or marks it for refund when a retry superseded it or its discounts no longer apply.
- A second card that pays on a page whose first card was refused, while Nexi doesn't answer the lookup. The old model assumed redelivery, and the sweep selected only pending orders, so the capture had no pass and no refund. The sweep now asks about ended payments too.
- Two concurrent deliveries of one unprocessed notification. Both pass `claimRetry`. The order lock and the paid-attempt checks in `markPaid` and `recoverEntryPack` keep one activation.
- A fulfillment run that dies after sending the confirmation. The next run sends again, but the idempotency key delivers one email. An unconfirmed invoice delivery leaves `awaiting_delivery`, which the sweep retries.

## Assumptions and limits

QR side:

- One reservation, two credits and the window's card. The card settles in the window, is refunded after another payment won, or starts late recovery. Its in-place retry, hold cleanup and Nexi lookups belong to `verify-checkout-payment-lifecycle`, and the card's recovery task is assumed queued once admitted.
- Left out: operator cancellation other than of a reservation whose late payment needs a review, a winner flipped to refund by cancellation or restored, hold release and rebooking details, Team Tables, staff completion after refund eligibility, debits, zero amounts, unmatched or absent references (staff can record the return of an incoming one, once, and the row stays listed), the `0558` payout filter, malformed or oversized statements, and observation-time lateness of a credit booked inside the window.
- A poll reads the statement while an attempt on the account is payable, after a later QR checkout wakes polling, or for the late-payment sweep, which looks for transfers until 7 days after an unpaid window ended. A redelivered failed poll is modeled as replaying dispatch only. The model leaves the sweep out, so it doesn't promise that a credit sent after the window is read. `late-payment-reconciliation.postgres.test.ts` covers that.
- Liveness rests on bounded retries that the model treats as unbounded. Cloud Tasks redelivers a failed poll for at most 24 hours and a recovery task for at most 7 days (`queue-contracts.ts`), and the model assumes a retry succeeds within them. The recovery outcome is a free choice.

Entry-pack side:

- One entry pack, card only. Fio QR is never offered for passes.
- "Try payment again" needs a provider that proves the earlier page closed without payment. The production Nexi adapter never does (no code sets `closedWithoutPayment`), so the retry and superseded attempts are unreachable with Nexi today. The model keeps the retry, with the earlier page still able to capture, to check `admit` and the superseded-capture refund. The provider lookup and `admit` collapse into one step.
- Left out: unlimited passes and their Dotypos days, gifts, withdrawals, zero-amount purchases, status-page finalization, a capture the sweep finds past the cutoff without a held event, refunds, voids, authorizations and wrong amounts at Nexi, and quote validity at late recovery (`recoverEntryPack` doesn't check `validUntil`, which is a policy question, not modeled). `pass-money-outcomes.postgres.test.ts` covers the money states, gifts and Unlimited passes.
- Nexi can capture on any page it issued, at any time, also after it refused an earlier card on that page. The model assumes that Nexi delivers each notification event once, with up to two deliveries in flight, and doesn't rely on a redelivery, which Nexi doesn't document. It assumes that Nexi eventually answers the sweep. The code asks about an ended payment until 7 days after its creation. A capture whose notification never arrives at all on an ended pass is not found: the sweep needs the recorded event. A stale refusal applied after the capture paid the attempt changes nothing.
- The model accepts a notification in the `markPaid` step. In the code, `markPaid` commits and fulfillment runs inline before `markProcessed` accepts the event, and a redelivery after a crash finds the attempt paid and changes nothing.
- The buyer has a login email, and invoice delivery is eventually confirmed. A fulfillment run that sent the confirmation eventually records it. The idempotency key is assumed to deduplicate for as long as the sweep retries.

## Scratch check

The scratch change dropped the `lastProviderOperationId` comparison in `recordVerifiedQrPayment` (`payment-lifecycle.repository.ts`), so a second exact credit on a paid QR attempt became a second winner. Following this skill with a Postgres database, `verify.sh` failed in `fio-payment-settlement.service.postgres.test.ts`: the duplicate credit's dispatch queued fulfillment where the test expects a refund. The model's matching fault is `keepEverySettledCredit`. Restoring the line removed that failure.

## Keeping the model synchronized

When a covered file changes, rerun the runner and read every new trace with /statechart. Replay its steps against the code, as a test where possible. If the code allows the trace, report it as a finding, add it to `findings` in `verify.sh`, and add it to this skill. Don't fix product code unless the user asks. If the model allows a step the code rules out, fix the model and keep the rule.

When a fix lands, the runner says the finding no longer reproduces. Remove it from `findings` and from this skill, and confirm its deliberate fault still breaks the rule. For an intended behavior change, update the model, the tests and the coverage record together. Advance the sync commit only after confirming that the model describes the code at the new commit. Use /maintain-formal-verification-skill when aligning the model after code changes.
