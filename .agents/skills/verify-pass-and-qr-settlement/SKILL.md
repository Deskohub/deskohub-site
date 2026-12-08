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

The runner first runs the targeted Fio and entry-pack tests with the Workspace `test` script. It then runs the bounded TLA+ model with TLC on Java. It checks the rules that hold, one deliberate fault per rule, and the recorded findings. When `TLA2TOOLS` is unset, it downloads a pinned TLC jar and checks its checksum. The model has 5,186 states. The tests and the 15 TLC runs, mostly JVM start-up, take about a minute together on an idle machine.

While findings are open, the runner prints each finding's trace and ends with `Open findings on the faithful model: ...`, then exits 1. That ending means the code still matches the sync commit. Any other failure is new:

- a failing test;
- `A rule outside the recorded findings breaks`;
- `Expected <fault> to violate <rule>`;
- `Finding <rule> no longer reproduces`.

Use /statechart to read each shortest counterexample in plain words, and to regenerate the chart from the tracked model, config and view. Keep its output in a scratch directory. The model is larger than the chart budget, so the chart shows only the bug paths.

## Coverage

Code sync commit `b59e05d97d479313d28aba7d9c4e9061ab567f20`.

Paths are under `packages/workspace-backend/src/features/` unless they start with `apps/`.

QR bank transfer, which Fio settles. It applies only to public reservations.

- `checkout/backend/payment/fio-payment-settlement.service.ts`: `recordMovement`, `claimSettlement`, `dispatchSettlement`, `retryPendingDispatch` and `compareAmount`.
- `checkout/backend/repositories/fio-payment-settlement.repository.ts`: `claimMovement`, `settleExactCredit`, `resolveRecovery`, `listPendingDispatch`, `listForStaff` and `markManualRefunded`.
- `checkout/backend/repositories/qr-payment.repository.ts`: `findByReference` and `hasPayableAttempts`, which gates polling.
- `checkout/backend/repositories/payment-lifecycle.repository.ts`: `recordVerifiedQrPayment`, `admitLatePublicSettlement`, `canRecoverPublicReservation`, the window branch of `markPaid` with `requireCardSettlementRefund`, and `expirePublicPaymentWindow`.
- `checkout/backend/fio/fio-account-poller.service.ts`: `consume` and `readAndIngest`, plus the `hasPayableAttempts` gate in claim and finish. Coverage moves only after every movement succeeds.
- `checkout/backend/payment/late-payment-recovery.service.ts` decides the outcome of a late payment. `checkout/backend/repositories/late-payment-recovery.repository.ts` settles it and moves the Fio row to `winner` or `refund_required` through `resolveRecovery`.
- `checkout/backend/fulfillment/paid-fulfillment-reconciliation.ts` is the daily fulfillment backstop. It selects orders through `selectStalledPaidFulfillments` in `checkout/backend/fulfillment/fulfillment-ledger.repository.ts`.

Entry pack paid by Nexi card.

- `passes/backend/entry-pack-order-payment-handler.ts`:
  - the retry guard in `admit`;
  - `markPaid` and `markTerminal`;
  - `recoverEntryPack`, `recordLateCapture` and `startRecovery`.
- `passes/backend/entry-pack-settlement.ts` `settlePassPurchase` activates or voids the pass.
- `passes/backend/entry-pack-purchase.ts` `readEntryPackPaymentRetry` and `payForEntryPack` offer "Try payment again" only after `confirmed_unpaid` (`checkout/backend/payment/late-payment-verification.service.ts`).
- `passes/backend/pass-purchase-reconciliation.ts` selects expired and unfulfilled orders and calls `finalizePendingProviderPayment` in `checkout/backend/payment/provider-payment-finalization.service.ts`. There, `resolvePendingProviderOrder` returns `abandoned` for no Nexi activity past the cutoff, which ends the attempt. A Nexi success or failure the sweep finds goes through `markVerifiedPaymentPaid` or `markVerifiedPaymentTerminal`, the same handler calls a notification makes, and the model leaves both to the notification.
- `passes/backend/pass-purchase-fulfillment.ts` `fulfillBuyer` sends the confirmation, then records `awaiting_delivery`, then invoices.
- `passes/backend/entry-pack-purchase-email.tsx` sets the `entry-pack-purchase:<order>` idempotency key.
- `checkout/backend/payment/payment-webhook-processor.ts` (`processNotification`, `claimDuplicateRetry`, `applyVerifiedOutcome`, `markPaidAndFulfill`, `startLatePaymentRecovery`, `markPaymentTerminal`) and `checkout/backend/repositories/webhook-event.repository.ts` `claimRetry` route a Nexi notification.

The runner's tests sit under `apps/deskohub-workspace/features/`:

- Fio movements, the poller, settlement, the late-recovery queue, the paid-fulfillment queue and the Fio refund action;
- entry-pack purchase and status.

`packages/workspace-backend/formal/pass-and-qr-settlement/PassAndQrSettlement.tla` models one order. It is either a QR reservation with two credits and the window's card, or an entry pack with its first card attempt and one retry. Each action comment names the code it stands for.

## Rules and counterexamples

| Rule | Promise | Deliberate fault |
| --- | --- | --- |
| `QrOneCreditKept` | A reservation keeps at most one payment, card or QR. A card captured after a QR win, and a QR credit after a card win, are marked for refund. | A second exact credit on a paid QR attempt is kept: the `lastProviderOperationId` check is dropped. |
| `QrCreditDecidedOnce` | Each Fio movement reaches one payment decision, however often it is polled. | The movement claim has no unique key, so a repeated poll decides again. |
| `QrExactCreditHasExit` | Every exact credit to the order's reference is kept, in late-payment recovery, or listed for refund. | A second exact credit on a paid order stays a discrepancy. |
| `QrCreditHasExit` | The same for every credit to the order's reference, whatever its amount. Open finding. | Same as `QrExactCreditHasExit`. |
| `QrKeptCreditFulfilled` | A kept credit gets paid fulfillment queued. | A failed dispatch acknowledges the poll, and the daily backstop skips the order. |
| `QrLateCreditResolves` | A late credit's recovery ends, recovered or refunded. | A failed dispatch acknowledges the poll, so the recovery is never queued. |
| `PackOnePaymentKept` | An entry pack keeps at most one card payment. Every other capture is marked for refund. | A late capture on a superseded attempt is kept. Superseded attempts need a retry, which Nexi doesn't offer today, so this guards the code for a provider that does. |
| `PackActivePassKept` | An active pass always rests on the order's kept payment. | Recovery skips the paid-attempt check. A second concurrent delivery then marks the kept payment for refund while the pass stays active. |
| `PackActivatedOnce` | The pass is activated once. | `markPaid` re-runs the settlement for an attempt that is already paid, and `settlePassPurchase` drops its status guard. A second concurrent delivery activates again. Both guards must fail together. |
| `PackConfirmedOnce` | The buyer gets one purchase confirmation. | The confirmation is sent without its idempotency key. A run that dies after sending sends it again. |
| `PackPaidDelivered` | A paid entry pack is eventually fulfilled. | The sweep skips `awaiting_delivery`, so an unconfirmed invoice delivery is never retried. |
| `PackCaptureResolves` | Every captured card payment ends kept or marked for refund. | A refused `markPaid` accepts the notification. The sweep ends the attempt between the processor's read and `markPaid`, and the capture is lost. |
| `CHECK_DEADLOCK` | Every unfinished state can move. Finished states have the explicit `Done` action. | Removing `Done`. |

## Findings at the sync commit

- `QrCreditHasExit` breaks. The customer transfers to the order's reference, with any amount other than the exact quote. `recordMovement` claims the movement, and `compareAmount` returns `amount_mismatch` (or `currency_mismatch`). The settlement stays `discrepancy`, linked to the order and attempt. Nothing changes that row afterwards. Only a newly inserted claim gets settled. The staff queues in `listForStaff` show unmatched discrepancies (no order) and `refund_required` rows only. `markManualRefunded` accepts only `refund_required`. So the credit is not applied, not on any staff queue, and cannot be recorded as refunded. It shows only in the order's Fio evidence (`listForOrder`). The reservation then expires unpaid.

  A scratch Postgres test confirmed this at the sync commit. It reused `fio-payment-settlement.service.postgres.test.ts`'s `short-credit` movement: neither staff queue listed it, and `markManualRefunded` returned `null`. The test was not kept. The specification says only an exact credit qualifies and that staff refund Fio manually. It does not say how a non-qualifying credit reaches staff, so the owner decides between a staff queue, a refund path, or applying an overpayment. Until then the rule stays strict. Code fixes need the user's go-ahead.

Checked and closed at the sync commit:

- A duplicate or overlapping poll of one movement. The unique claim returns the stored row without a new decision, and dispatch repeats under deduplicated queue names.
- A second exact credit, or a QR credit after the card won. It is `refund_required` and appears on the staff refund queue. A card captured after a QR win goes to `requireCardSettlementRefund`. A late card on an unpaid reservation starts recovery unless another attempt already holds one, and then it is refunded too.
- A crash between the movement's commit and its dispatch. The poll delivery fails and keeps coverage. Cloud Tasks redelivers it, and the re-read or `retryPendingDispatch` dispatches again. Winners also have the daily backstop.
- An entry pack's provider cutoff race. The sweep sees no Nexi activity, the buyer then pays, and the sweep ends the attempt. Or the sweep ends it between the processor's read and `markPaid`. Either way the refusal becomes HTTP 500, and the redelivery reads the ended attempt and recovers it, or marks it for refund when a retry superseded it or its discounts no longer apply.
- Two concurrent deliveries of one unprocessed notification. Both pass `claimRetry`. The order lock and the paid-attempt checks in `markPaid` and `recoverEntryPack` keep one activation.
- A fulfillment run that dies after sending the confirmation. The next run sends again, but the idempotency key delivers one email. An unconfirmed invoice delivery leaves `awaiting_delivery`, which the sweep retries.

## Assumptions and limits

QR side:

- One reservation, two credits and the window's card. The card settles in the window, is refunded after another payment won, or starts late recovery. Its in-place retry, hold cleanup and Nexi lookups belong to `verify-checkout-payment-lifecycle`, and the card's recovery task is assumed queued once admitted.
- Left out: operator cancellation, a winner flipped to refund by cancellation or restored, hold release and rebooking details, Team Tables, the `review_required` recovery outcome, manual refunds, unmatched or absent references, the `0558` payout filter, malformed or oversized statements, and observation-time lateness of a credit booked inside the window.
- A poll reads the statement only while an attempt on the account is payable, or after a later QR checkout wakes polling. A redelivered failed poll is modeled as replaying dispatch only. A credit sent after the window is read only after later QR activity. The specification accepts that, and the model doesn't promise it happens.
- Liveness rests on bounded retries that the model treats as unbounded. Cloud Tasks redelivers a failed poll for at most 24 hours and a recovery task for at most 7 days (`queue-contracts.ts`), and the model assumes a retry succeeds within them. The recovery outcome is a free choice.

Entry-pack side:

- One entry pack, card only. Fio QR is never offered for passes.
- "Try payment again" needs a provider that proves the earlier page closed without payment. The production Nexi adapter never does (no code sets `closedWithoutPayment`), so the retry and superseded attempts are unreachable with Nexi today. The model keeps the retry, with the earlier page still able to capture, to check `admit` and the superseded-capture refund. The provider lookup and `admit` collapse into one step.
- Left out: unlimited passes and their Dotypos days, gifts, withdrawals, zero-amount purchases, status-page finalization, a capture the sweep itself settles, and quote validity at late recovery (`recoverEntryPack` doesn't check `validUntil`, which is a policy question, not modeled).
- Nexi can capture on any page it issued, at any time, also after it refused an earlier card on that page. It redelivers each notification event until Workspace accepts it, with up to two deliveries in flight. A stale refusal applied after the capture paid the attempt changes nothing. The sweep selects only pending and unfulfilled orders, and entry-pack late recovery runs only from a notification, so a capture on an ended order relies on Nexi redelivery.
- The model accepts a notification in the `markPaid` step. In the code, `markPaid` commits and fulfillment runs inline before `markProcessed` accepts the event, and a redelivery after a crash finds the attempt paid and changes nothing.
- The buyer has a login email, and invoice delivery is eventually confirmed. A fulfillment run that sent the confirmation eventually records it. The idempotency key is assumed to deduplicate for as long as the sweep retries.

## Scratch check

The scratch change dropped the `lastProviderOperationId` comparison in `recordVerifiedQrPayment` (`payment-lifecycle.repository.ts`), so a second exact credit on a paid QR attempt became a second winner. Following this skill with a Postgres database, `verify.sh` failed in `fio-payment-settlement.service.postgres.test.ts`: the duplicate credit's dispatch queued fulfillment where the test expects a refund. The model's matching fault is `keepEverySettledCredit`. Restoring the line brought the runner back to the one recorded finding.

## Keeping the model synchronized

When a covered file changes, rerun the runner and read every new trace with /statechart. Replay its steps against the code, as a test where possible. If the code allows the trace, report it as a finding, add it to `findings` in `verify.sh`, and add it to this skill. Don't fix product code unless the user asks. If the model allows a step the code rules out, fix the model and keep the rule.

When a fix lands, the runner says the finding no longer reproduces. Remove it from `findings` and from this skill, and confirm its deliberate fault still breaks the rule. For an intended behavior change, update the model, the tests and the coverage record together. Advance the sync commit only after confirming that the model describes the code at the new commit. Use /maintain-formal-verification-skill when aligning the model after code changes.
