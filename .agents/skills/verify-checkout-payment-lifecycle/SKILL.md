---
name: verify-checkout-payment-lifecycle
description: Workspace checkout public payment window, Nexi card retry, try payment again, hold cleanup, expirePublicPaymentWindow, markPaid, late-payment recovery, Cloud Tasks duplicate task name, operator cancel and force-cancel, cancellation_failed reclaim, late_payment_recovery_in_progress, refund, TLA+, TLC, statechart.
---

# Verify checkout payments, holds and late-payment recovery

From the repository root, run:

```sh
packages/workspace-backend/formal/checkout-payment-lifecycle/verify.sh
```

Install the repository dependencies first. A fresh worktree also needs the generated i18n messages (`bun run i18n:compile` in `packages/i18n`) and Igloohome client (`bun run generate` in `packages/igloohome`), or the tests fail to import them. The runner runs the fast checkout unit tests with the Workspace `test` script. It then runs the bounded TLA+ model with TLC on Java: the rules that hold, one deliberate fault per rule, and the recorded findings. It downloads a pinned, checksum-verified TLC jar when `TLA2TOOLS` is unset. The whole run takes about 20 seconds.

With no open findings, the runner ends with TLC's check of the tracked config, `Model checking completed. No error has been found.`, and exits 0. Any other failure is new: a failing unit test, `A rule outside the recorded findings breaks the faithful model`, or `Expected <fault> to violate <rule>`. While `findings` in `verify.sh` lists a rule, the runner prints its trace, ends with `Open findings on the faithful model: ...`, and exits 1, and `Finding <rule> no longer reproduces` means a fix landed.

Use /statechart to read each shortest counterexample in plain words and to regenerate the chart from the tracked model, config and view. Keep its output in a scratch directory.

## Coverage

Code sync commit `563b9d908659ad40d48d145b69e00d79280dd1dc`.

Paths are under `packages/workspace-backend/src/` unless they start with `apps/`.

- `features/checkout/backend/repositories/payment-lifecycle.repository.ts` functions `admitPublicAttempt`, `createPendingProviderAttempt`, `admitFirstAttempt`, `markPaid`, `admitLatePublicSettlement`, `canRecoverPublicReservation`, `expirePublicPaymentWindow` and `markTerminal`, plus `markTerminal` in `repositories/payment-terminal-transitions.ts`. They open and switch the window, admit a retry outside it, settle or refuse a payment, and end attempts.
- `features/checkout/backend/holds/reservation-hold-cleanup.service.ts`: the shared-window and own-hold branches, `settlePendingProviderPayment` and `releaseExpiredHold`, with `finalizePendingProviderPayment` in `payment/provider-payment-finalization.service.ts`. They decide which attempt Nexi is asked about before a hold is released. `release` in `holds/dotypos-hold-release.service.ts` moves a hold Dotypos keeps to `cancellation_failed`, which cleanup leaves for an operator.
- `features/checkout/backend/checkout/checkout-payment-retry.service.ts` `prepare` and `features/checkout/backend/holds/payment-retry-hold.service.ts` `keepLiveHold`, `releaseOwnHold` and `bookAgain` gate "Try payment again" and pick the hold it keeps.
- `features/checkout/backend/payment/payment-webhook-processor.ts` `applyVerifiedOutcome`, `markPaidAndFulfill` and `startLatePaymentRecovery` route a Nexi notification.
- `features/checkout/backend/payment/reservation-order-payment-handler.ts` `startRecovery` and `resumeRecovery`, `payment/late-payment-recovery-queue.service.ts` and `shared/backend/queue/cloud-tasks-queue-publisher.ts` commit a recovery, then enqueue it under a deduplicated task name.
- `features/checkout/backend/payment/late-payment-recovery.service.ts` `recoverClaimed`, `unrecoverablePaymentFailureCode`, `recoverClaimedReservation` and `settleWithReplacement`, with `claim` and `settle` in `features/checkout/backend/repositories/late-payment-recovery.repository.ts`, claim a recovery, then refund or rebook the late payment. `settle` refuses `recovered` for an operator-cancelled reservation.
- `features/administration/reservation-administration.service.ts` `cancel` and `features/reservation/reservation-cancellation-policy.ts` `canCancelReservation` let an operator cancel, with force for a pending payment. `claimAdministrationCancellation` and `claimRequestedCancellation` in `features/reservation/backend/workspace-reservation.repository.ts` call `lockRecoveriesForCancellation` and `refundRecoveriesForCancellation` in the recovery repository: cancel refuses while a recovery is processing and refunds every pending one. `recordRequestedCancellationClaim` records the operator as the cause, also when the claim resumes a failed or stalled release; only a customer withdrawal's cause stays.
- The runner's unit tests under `apps/deskohub-workspace/features/checkout/backend/` (hold cleanup and its trace, payment retry, provider finalization, late-payment verification, the recovery queue, recovery trace and hold release, the Nexi webhook), `apps/deskohub-workspace/features/administration/reservation-administration.service.test.ts` and `apps/deskohub-workspace/shared/backend/queue/cloud-tasks-queue-publisher.test.ts`.
- `packages/workspace-backend/formal/checkout-payment-lifecycle/CheckoutPaymentLifecycle.tla` models one public CZK order paid by card: the window's card attempt, one in-place retry, the hold deadline, cleanup, Nexi notifications with redelivery, late-payment recovery and its Cloud Task, and an operator cancel. Each action comment names the code it stands for.

## Rules and counterexamples

| Rule | Promise | Deliberate fault |
| --- | --- | --- |
| `NoStrandedCapture` | Workspace never refuses a payment Nexi captured and leaves it with no refund or recovery. | A failed window card ends the order's payment, so a retry keeps the window's deadline. Cleanup asks Nexi only about the window card, releases the hold over the pending retry, and the retry's later payment is refused on every redelivery. |
| `HoldReleasedOnlyAfterLookup` | A hold is released only after a Nexi lookup ended every attempt that could still pay. | Own-hold cleanup releases without looking the active attempt up. |
| `OnePaymentKept` | A paid order keeps only its active attempt's payment. A payment on an earlier page is refunded. | A late payment on the first card page after the retry was paid is kept. |
| `ForcedCancellationStands` | Nothing books or settles a reservation again after an operator force-cancelled its pending payment. | Recovery ignores the forced pending-payment cancellation code. |
| `OperatorCancellationStands` | The same for every operator cancellation, with or without force, also one that resumes a hold release Dotypos refused. | Two faults. Recovery refunds only the forced code: the retried card fails, an operator cancels, the customer pays on the retried page, and recovery books the reservation again. The claim keeps a failed release's cause: cleanup's release fails, the customer pays on the window page, an operator cancels, and the redelivered payment starts a recovery that books the reservation again. |
| `UnfinishedBankStepStaysEnded` | An attempt cleanup gave up on, because the bank step stayed unfinished for a day, is never settled or recovered. A late payment on it is refunded. | A late payment on such an attempt books the reservation again. |
| `PendingRecoveryResolves` | Every pending or processing late-payment recovery ends, recovered or refunded. | Two faults. A cancel leaves pending recoveries alone: after a lost enqueue, Nexi redeliveries only mark the payment for refund and nothing queues the recovery. A failed recovery run acknowledges its Cloud Task: once the hold is released, or while every run fails, nothing queues the recovery again. |
| `CHECK_DEADLOCK` | Every unfinished state can move. Finished states have the explicit `Done` action. | Removing `Done`. |

## Findings at the sync commit

None open. Checked and closed at the sync commit:

- `OperatorCancellationStands`, #1888: an operator cancel without force was silently reversed when a late payment's recovery rebooked the reservation, also through a payment on the retried page after the cancel. `unrecoverablePaymentFailureCode` now refunds for any operator cancellation, and `settle` refuses `recovered` for one. An operator's claim of a `cancellation_failed` or stalled `cancelling` reservation kept the release's cause, such as `hold_expired`, so a later payment still rebooked it. The claim now records the operator.
- `PendingRecoveryResolves`, #1888: a cancel stranded a pending recovery whose enqueue was lost. `claimRequestedCancellation` now refunds every pending recovery in the claim transaction and refuses while one is processing, so a cancel can't strand a recovery or race its run.
- In-place card retry against the window. `markTerminal` ends only the window card and keeps the order pending until the window ends, and retry needs an ended payment. After the window ends, the shared hold is past its deadline, so `keepLiveHold` refuses and `bookAgain` takes a fresh deadline. Cleanup then takes the own-hold branch and looks up the retry. This covers card attempts only. No QR attempt was found that ends inside a live window, but the model doesn't check that.
- Forced pending-payment cancellation. `canRecoverPublicReservation` refunds a late window-card payment, and `unrecoverablePaymentFailureCode` refunds one that reached recovery.
- Cloud Tasks duplicate names alone. A failed recovery run returns 500, so Cloud Tasks retries the same task for up to 7 days. A re-drive dropped as a duplicate meanwhile loses nothing.

## Assumptions and limits

One order, the window's card attempt and one retry. QR bank transfer, Fio settlement, team tables, entry packs, table moves, customer withdrawal and status-page re-drives are left out. Nexi can capture on any page it issued, at any time. It redelivers a notification until Workspace accepts it. Cloud Tasks retries a queued task, and a retried recovery run eventually succeeds after claiming its stale processing row again, so a run failing for 7 days is out of scope. A recovery run's check and settlement are one step, since cancel refuses while a run holds the claim. A refused cancel isn't retried. A task still queued for a recovery the cancel refunded only replays that outcome, which the model leaves out. Retry admission collapses the hold step and the attempt transaction into one step. An operator cancel collapses the claim and the Dotypos cancel. Shared-window cleanup collapses `expirePublicPaymentWindow` and the hold release, which run under the order's lock. Operators cancel only held or release-failed, unpaid reservations here: cancelling a paid order is left out. With no recovery sweeper, once a hold is released a pending recovery ends only because Nexi redelivers. Liveness rests on that. A release can fail and leave the hold `cancellation_failed`, which only an operator, a recovery or a customer's retry moves on. The operator's own Dotypos cancel and the retry's release of such a hold always succeed, and a stalled `cancelling` claim is left out. Whether recovery finds the spot free is a free choice.

## Scratch check

Temporarily returning `null` instead of `pendingProviderPayment(active)` in the own-hold branch of `reservation-hold-cleanup.service.ts` released an expired hold without asking Nexi about its pending attempt. Following this skill, `verify.sh` failed in the hold-cleanup unit tests, and the model's matching fault is `releaseWithoutLookup`. Restoring the line brought the runner back to its expected ending.

## Keeping the model synchronized

When a covered file changes, rerun the runner and read every new trace with /statechart. Replay its steps against the code, as a test where possible. If the code allows the trace, report it as a finding, add it to `findings` in `verify.sh`, and add it to this skill. Don't fix product code unless the user asks. If the model allows a step the code rules out, fix the model and keep the rule. When a fix lands, the runner says the finding no longer reproduces. Then remove it from `findings` and from this skill, and confirm its deliberate fault still breaks the rule. For an intended behavior change, update the model, the tests and the coverage record together. Advance the sync commit only after confirming that the model describes the code at the new commit. Use /maintain-formal-verification-skill when aligning the model after code changes.
