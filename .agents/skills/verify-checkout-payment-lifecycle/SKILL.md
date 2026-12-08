---
name: verify-checkout-payment-lifecycle
description: Workspace checkout public payment window, Nexi card retry, try payment again, hold cleanup, expirePublicPaymentWindow, markPaid, late-payment recovery, Cloud Tasks duplicate task name, operator force-cancel, refund, TLA+, TLC, statechart.
---

# Verify checkout payments, holds and late-payment recovery

From the repository root, run:

```sh
packages/workspace-backend/formal/checkout-payment-lifecycle/verify.sh
```

Install the repository dependencies first. A fresh worktree also needs the generated i18n messages (`bun run i18n:compile` in `packages/i18n`) and Igloohome client (`bun run generate` in `packages/igloohome`), or the tests fail to import them. The runner runs the fast checkout unit tests with the Workspace `test` script. It then runs the bounded TLA+ model with TLC on Java: the rules that hold, one deliberate fault per rule, and the recorded findings. It downloads a pinned, checksum-verified TLC jar when `TLA2TOOLS` is unset. The whole run takes about 20 seconds.

While findings are open, the runner prints each finding's trace, ends with `Open findings on the faithful model: ...`, and exits 1. That ending means the code still matches the sync commit. Any other failure is new: a failing unit test, `A rule outside the recorded findings breaks`, `Expected <fault> to violate <rule>`, or `Finding <rule> no longer reproduces`.

Use /statechart to read each shortest counterexample in plain words and to regenerate the chart from the tracked model, config and view. Keep its output in a scratch directory.

## Coverage

Code sync commit `c1e9f6a6a86e7eb6b73c276efdb507d235f51e29`.

Paths are under `packages/workspace-backend/src/` unless they start with `apps/`.

- `features/checkout/backend/repositories/payment-lifecycle.repository.ts` functions `admitPublicAttempt`, `createPendingProviderAttempt`, `admitFirstAttempt`, `markPaid`, `admitLatePublicSettlement`, `canRecoverPublicReservation`, `expirePublicPaymentWindow` and `markTerminal`, plus `markTerminal` in `repositories/payment-terminal-transitions.ts`. They open and switch the window, admit a retry outside it, settle or refuse a payment, and end attempts.
- `features/checkout/backend/holds/reservation-hold-cleanup.service.ts`: the shared-window and own-hold branches, `settlePendingProviderPayment` and `releaseExpiredHold`, with `finalizePendingProviderPayment` in `payment/provider-payment-finalization.service.ts`. They decide which attempt Nexi is asked about before a hold is released.
- `features/checkout/backend/checkout/checkout-payment-retry.service.ts` `prepare` and `features/checkout/backend/holds/payment-retry-hold.service.ts` `keepLiveHold`, `releaseOwnHold` and `bookAgain` gate "Try payment again" and pick the hold it keeps.
- `features/checkout/backend/payment/payment-webhook-processor.ts` `applyVerifiedOutcome`, `markPaidAndFulfill` and `startLatePaymentRecovery` route a Nexi notification.
- `features/checkout/backend/payment/reservation-order-payment-handler.ts` `startRecovery` and `resumeRecovery`, `payment/late-payment-recovery-queue.service.ts` and `shared/backend/queue/cloud-tasks-queue-publisher.ts` commit a recovery, then enqueue it under a deduplicated task name.
- `features/checkout/backend/payment/late-payment-recovery.service.ts` `recoverClaimed`, `unrecoverablePaymentFailureCode` and `recoverClaimedReservation` refund or rebook a late payment.
- `features/administration/reservation-administration.service.ts` `cancel` and `features/reservation/reservation-cancellation-policy.ts` `canCancelReservation` let an operator cancel, with force for a pending payment.
- The runner's unit tests under `apps/deskohub-workspace/features/checkout/backend/` (hold cleanup and its trace, payment retry, provider finalization, late-payment verification, the recovery queue, recovery trace and hold release, the Nexi webhook), `apps/deskohub-workspace/features/administration/reservation-administration.service.test.ts` and `apps/deskohub-workspace/shared/backend/queue/cloud-tasks-queue-publisher.test.ts`.
- `packages/workspace-backend/formal/checkout-payment-lifecycle/CheckoutPaymentLifecycle.tla` models one public CZK order paid by card: the window's card attempt, one in-place retry, the hold deadline, cleanup, Nexi notifications with redelivery, late-payment recovery and its Cloud Task, and an operator cancel. Each action comment names the code it stands for.

## Rules and counterexamples

| Rule | Promise | Deliberate fault |
| --- | --- | --- |
| `NoStrandedCapture` | Workspace never refuses a payment Nexi captured and leaves it with no refund or recovery. | A failed window card ends the order's payment, so a retry keeps the window's deadline. Cleanup asks Nexi only about the window card, releases the hold over the pending retry, and the retry's later payment is refused on every redelivery. |
| `HoldReleasedOnlyAfterLookup` | A hold is released only after a Nexi lookup ended every attempt that could still pay. | Own-hold cleanup releases without looking the active attempt up. |
| `OnePaymentKept` | A paid order keeps only its active attempt's payment. A payment on an earlier page is refunded. | A late payment on the first card page after the retry was paid is kept. |
| `ForcedCancellationStands` | Nothing books or settles a reservation again after an operator force-cancelled its pending payment. | Recovery ignores the forced pending-payment cancellation code. |
| `OperatorCancellationStands` | The same for every operator cancellation, with or without force. | Same as `ForcedCancellationStands`. |
| `RecoveryResolvesWithoutOperatorCancel` | Every pending late-payment recovery ends, recovered or refunded, when no operator cancels without force. | A failed recovery run acknowledges its Cloud Task. Once the hold is released, or while every run fails, nothing queues the recovery again. |
| `PendingRecoveryResolves` | Every pending late-payment recovery ends, recovered or refunded. | Same as `RecoveryResolvesWithoutOperatorCancel`. |
| `CHECK_DEADLOCK` | Every unfinished state can move. Finished states have the explicit `Done` action. | Removing `Done`. |

## Findings at the sync commit

Two findings share one root cause: an operator cancel without force and a late-payment recovery ignore each other. `cancel` doesn't read `late_payment_recoveries`. `recoveries.start` checks no cancellation cause, and `unrecoverablePaymentFailureCode` checks only the forced code. The specification promises only that a forced cancellation stands. `canRecoverPublicReservation` excluding the operator cause suggests that any operator cancellation should stand, but the owner has to decide that. Until then the rule stays strict. Neither finding has been replayed as a Postgres test yet. Code fixes need the user's go-ahead.

- `OperatorCancellationStands` breaks. The customer pays on the window's card page, and the capture arrives after the 30-minute window. `markPaid` admits it through `admitLatePublicSettlement` and starts recovery, leaving `payment_state` expired. An operator cancels: `canCancelReservation` allows it because the payment isn't pending, and `cancel` doesn't read `late_payment_recoveries`. The recovery run gets `already_released` from the hold release. `unrecoverablePaymentFailureCode` checks only the forced code, so `recreateReservation` books Dotypos again and settles the cancelled reservation as paid. The operator's cancellation is silently reversed. The model also reaches this through the retry: the retried card fails, an operator cancels, and the customer then pays on the retried page. `applyVerifiedOutcome` sends that ended attempt to `startLatePaymentRecovery`, so a guard in `cancel` alone doesn't close it. A late QR credit enters the same recovery through `recordVerifiedQrPayment` and `admitLatePublicSettlement`. The model leaves QR out.
- `PendingRecoveryResolves` breaks. The same late card payment starts recovery. Then the process dies after the row commits and before the enqueue, or the enqueue fails. The operator then cancels. Nexi redelivers, `markPaid` refuses recovery because `canRecoverPublicReservation` excludes the operator cause, and it requires a refund instead. The pending row has no task, and nothing selects it again. The hold-cleanup cron skips a cancelled reservation, and the status page returns early for an order with a payment window (`reservation-checkout-status.service.ts`).

Checked and closed at the sync commit:

- In-place card retry against the window. `markTerminal` ends only the window card and keeps the order pending until the window ends, and retry needs an ended payment. After the window ends, the shared hold is past its deadline, so `keepLiveHold` refuses and `bookAgain` takes a fresh deadline. Cleanup then takes the own-hold branch and looks up the retry. This covers card attempts only. No QR attempt was found that ends inside a live window, but the model doesn't check that.
- Forced pending-payment cancellation. `canRecoverPublicReservation` refunds a late window-card payment, and `unrecoverablePaymentFailureCode` refunds one that reached recovery.
- Cloud Tasks duplicate names alone. A failed recovery run returns 500, so Cloud Tasks retries the same task for up to 7 days. A re-drive dropped as a duplicate meanwhile loses nothing.

## Assumptions and limits

One order, the window's card attempt and one retry. QR bank transfer, Fio settlement, team tables, entry packs, table moves, customer withdrawal and status-page re-drives are left out. Nexi can capture on any page it issued, at any time. It redelivers a notification until Workspace accepts it. Cloud Tasks retries a queued task, and a retried recovery run eventually succeeds, so a run failing for 7 days is out of scope. Retry admission collapses the hold step and the attempt transaction into one step. An operator cancel collapses the claim and the Dotypos cancel. Shared-window cleanup collapses `expirePublicPaymentWindow` and the hold release, which run under the order's lock. Operators cancel only held, unpaid reservations here: cancelling a paid order is left out. With no recovery sweeper, once a hold is released a pending recovery ends only because Nexi redelivers. Liveness rests on that. Dotypos still keeping the hold as new is assumed, so `cancellation_failed` holds are out. Whether recovery finds the spot free is a free choice.

## Scratch check

Temporarily returning `null` instead of `pendingProviderPayment(active)` in the own-hold branch of `reservation-hold-cleanup.service.ts` released an expired hold without asking Nexi about its pending attempt. Following this skill, `verify.sh` failed in the hold-cleanup unit tests, and the model's matching fault is `releaseWithoutLookup`. Restoring the line brought the runner back to the two recorded findings.

## Keeping the model synchronized

When a covered file changes, rerun the runner and read every new trace with /statechart. Replay its steps against the code, as a test where possible. If the code allows the trace, report it as a finding, add it to `findings` in `verify.sh`, and add it to this skill. Don't fix product code unless the user asks. If the model allows a step the code rules out, fix the model and keep the rule. When a fix lands, the runner says the finding no longer reproduces. Then remove it from `findings` and from this skill, and confirm its deliberate fault still breaks the rule. For an intended behavior change, update the model, the tests and the coverage record together. Advance the sync commit only after confirming that the model describes the code at the new commit. Use /maintain-formal-verification-skill when aligning the model after code changes.
