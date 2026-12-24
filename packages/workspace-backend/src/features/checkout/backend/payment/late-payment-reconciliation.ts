import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { currentPreciseInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Data, Duration, Effect } from "effect";
import { WorkspaceDatabase } from "../../../../db/database.service";
import { CheckoutAnalytics } from "../analytics/checkout-analytics.service";
import { FioPollWake } from "../fio/fio-poll-wake.service";
import { LatePaymentRecoveryRepository } from "../repositories/late-payment-recovery.repository";
import { paymentAttemptLogFields } from "../repositories/payment-attempt.repository";
import { QrPaymentRepository } from "../repositories/qr-payment.repository";
import {
  type UnreportedPaymentCheck,
  UnreportedPaymentRepository,
} from "../repositories/unreported-payment.repository";
import type { UnsettledPaymentProblem } from "../repositories/unsettled-provider-money";
import { recoveryClaimTimeout } from "./late-payment-recovery.service";
import { LatePaymentRecoveryQueueService } from "./late-payment-recovery-queue.service";
import { OrderPaymentHandlers } from "./order-payment-handlers.service";
import { PaymentProviders, type PaymentVerification } from "./payment-provider";
import { ProviderPaymentFinalizationService } from "./provider-payment-finalization.service";

/** Leaves a new recovery to the message its payment just queued. */
const recoveryStalledAfter = { minutes: 2 } as const;
const recoveryBatchLimit = 50;

/** Leaves an attempt that just ended to its own provider notification. */
const unreportedAfter = { minutes: 10 } as const;
const recentAttempt = { hours: 24 } as const;
const recentRecheckAfter = { hours: 1 } as const;
const recheckAfter = { hours: 6 } as const;
/** How long after its creation a card payment may still turn out paid. */
const unreportedLookback = { hours: 7 * 24 } as const;
const unreportedBatchLimit = 10;
const unreportedConcurrency = 5;
const verificationDeadline = Duration.seconds(8);

const lateTransferReadSpacing = { hours: 1 } as const;

/**
 * Queues every late-payment recovery again that waits without a run: its
 * message was lost while the queue was down, or its task ran out of retries.
 */
const requeueStalledRecoveries = Effect.fn(
  "latePaymentReconciliation.requeueStalledRecoveries"
)(function* (now: Temporal.Instant) {
  const recoveries = yield* LatePaymentRecoveryRepository;
  const queue = yield* LatePaymentRecoveryQueueService;
  const stalled = yield* recoveries.selectStalled({
    pendingBefore: now.subtract(recoveryStalledAfter),
    staleProcessingBefore: now.subtract(recoveryClaimTimeout()),
    limit: recoveryBatchLimit,
  });
  const [requeued, failures] = yield* Effect.partition(
    stalled,
    (paymentAttemptId) =>
      queue
        .enqueue({ paymentAttemptId, requeuedAt: now })
        .pipe(
          Effect.tapError((cause) =>
            Effect.logError(
              "Stalled late-payment recovery could not be queued again",
              { paymentAttemptId, cause }
            )
          )
        )
  );
  return { count: requeued.length, failed: failures.length };
});

/** What only staff can settle about a payment the provider reports not paid. */
const findUnsettledProblem = (
  verification: PaymentVerification
): UnsettledPaymentProblem | undefined => {
  if (!verification.mayHoldMoney || verification.moneyReturned === "fully") {
    return undefined;
  }
  if (verification.mismatches.length > 0) return "mismatch";
  if (verification.status !== "pending") return undefined;
  return verification.moneyReturned === "partly"
    ? "partly_refunded"
    : "not_captured";
};

/** The provider couldn't be asked about a payment. */
class ProviderDidNotAnswer extends Data.TaggedError("ProviderDidNotAnswer")<{
  readonly cause: unknown;
}> {}

/** The next run asks again instead of waiting out the usual spacing. */
const askAgainNextRun = Effect.fnUntraced(function* (
  paymentAttemptId: PaymentAttemptId,
  checkedAt: Temporal.Instant
) {
  const unreported = yield* UnreportedPaymentRepository;
  yield* unreported.returnCheck({
    paymentAttemptId,
    checkedAt,
    dueSince: checkedAt.subtract(recentRecheckAfter),
  });
});

/**
 * Settles a payment that is still open, as its notification would have. One
 * the provider reports as unfinished stays open.
 */
const settleOpenPayment = Effect.fnUntraced(function* (
  { attempt }: UnreportedPaymentCheck,
  checkedAt: Temporal.Instant
) {
  const finalization = yield* ProviderPaymentFinalizationService;
  const result = yield* finalization.finalizePendingProviderPayment({
    orderId: attempt.orderId,
    paymentAttemptId: attempt.id,
    verificationDeadline,
  });
  if (result === "provider_verification_failed") {
    yield* askAgainNextRun(attempt.id, checkedAt);
    return yield* new ProviderDidNotAnswer({ cause: result });
  }
  yield* Effect.logInfo("Open payment checked with its provider", { result });
  return (
    result === "paid" || result === "recovery_pending" || result === "terminal"
  );
});

const settleEndedPayment = Effect.fnUntraced(function* (
  { attempt, correlationId, isSharedWindowCard }: UnreportedPaymentCheck,
  checkedAt: Temporal.Instant
) {
  const unreported = yield* UnreportedPaymentRepository;
  const providers = yield* PaymentProviders;
  const handlers = yield* OrderPaymentHandlers;
  const analytics = yield* CheckoutAnalytics;
  const verification = yield* providers
    .forAttempt(attempt.provider)
    .verify({
      providerOrderId: attempt.providerOrderId,
      correlationId,
      amount: attempt.amount,
      securityToken: attempt.securityToken,
      deadline: verificationDeadline,
    })
    .pipe(
      Effect.tapError((error) =>
        error.invalidInput
          ? Effect.void
          : askAgainNextRun(attempt.id, checkedAt)
      )
    );
  if (verification.mismatches.length > 0 || verification.status !== "success") {
    const problem = findUnsettledProblem(verification);
    const { mismatches, providerStatus } = verification;
    if (problem) {
      yield* Effect.logError(
        "A payment that ended unpaid holds money staff have to settle at its provider",
        { problem, mismatches, providerStatus }
      );
    }
    yield* unreported.recordUnsettledMoney({
      paymentAttemptId: attempt.id,
      checkedAt,
      problem,
      providerStatus,
    });
    return false;
  }

  yield* Effect.logWarning(
    "Provider reports a payment that ended unpaid as paid"
  );
  const { orderId } = attempt;
  const { reservation: handler } = handlers.byKind;
  if (!handler) return yield* Effect.die("Reservations have no handler.");
  const { providerOperationId, providerStatus } = verification;
  const paidAt = yield* currentPreciseInstant;
  const recovery = handler.startRecovery({
    orderId,
    paymentAttemptId: attempt.id,
    providerOperationId,
    providerStatus,
    verifiedPaidAt: paidAt,
  });
  if (!isSharedWindowCard) {
    yield* recovery;
    return true;
  }

  const transition = yield* handler.markPaid({
    id: attempt.id,
    orderId,
    providerOperationId,
    providerStatus,
    paidAt,
  });
  if (transition.settlement === "recovery_pending") yield* recovery;
  if (transition.settlement) return true;
  if (transition.changed) {
    yield* analytics.paymentCompleted({
      attempt: transition.attempt,
      timestamp: transition.timestamp,
    });
  }
  yield* handler.scheduleFulfillment({
    orderId,
    paymentAttemptId: attempt.id,
  });
  return true;
});

const settleUnreportedPayment = Effect.fn(
  "latePaymentReconciliation.settleUnreportedPayment"
)(
  function* (check: UnreportedPaymentCheck, checkedAt: Temporal.Instant) {
    return check.isOpen
      ? yield* settleOpenPayment(check, checkedAt)
      : yield* settleEndedPayment(check, checkedAt);
  },
  (effect, { attempt }) =>
    effect.pipe(
      Effect.tapError((cause) =>
        Effect.logError("Unreported payment check failed", { cause })
      ),
      Effect.annotateLogs(paymentAttemptLogFields(attempt))
    )
);

/**
 * Asks the provider about card payments whose outcome nobody else follows up:
 * those that ended unpaid here, and open ones whose notification never settled
 * or whose hold ran out. The notification may never arrive again, and the
 * status page checks only while a customer has it open.
 */
const settleUnreportedPayments = Effect.fn(
  "latePaymentReconciliation.settleUnreportedPayments"
)(function* (now: Temporal.Instant) {
  const unreported = yield* UnreportedPaymentRepository;
  const { activeProviders } = yield* PaymentProviders;
  const checks = yield* unreported.claimChecks({
    providers: activeProviders,
    limit: unreportedBatchLimit,
    checkedAt: now,
    endedBefore: now.subtract(unreportedAfter),
    createdAfter: now.subtract(unreportedLookback),
    recentCreatedAfter: now.subtract(recentAttempt),
    recentCheckedBefore: now.subtract(recentRecheckAfter),
    checkedBefore: now.subtract(recheckAfter),
  });
  const [settled, failures] = yield* Effect.partition(
    checks,
    (check) => settleUnreportedPayment(check, now),
    { concurrency: unreportedConcurrency }
  );
  return { count: settled.filter(Boolean).length, failed: failures.length };
});

/**
 * Has the bank statement read for QR payments whose window closed. Polling
 * stops with the last payable QR payment, but a transfer can arrive days later.
 */
const wakeLateTransferPolls = Effect.fn(
  "latePaymentReconciliation.wakeLateTransferPolls"
)(function* (now: Temporal.Instant) {
  const qrPayments = yield* QrPaymentRepository;
  const polls = yield* FioPollWake;
  const { transaction } = yield* WorkspaceDatabase;
  const accounts = yield* qrPayments.findAccountsAwaitingLateTransfers(
    now.subtract(lateTransferReadSpacing)
  );
  const [woken, failures] = yield* Effect.partition(accounts, (accountKey) =>
    transaction(polls.wake(accountKey, { lateTransfers: true })).pipe(
      Effect.tapError((cause) =>
        Effect.logError("Late QR transfer read could not be queued", { cause })
      )
    )
  );
  return { count: woken.length, failed: failures.length };
});

/**
 * The fallback for money that arrives after its payment ended and that no
 * message or notification follows up: each payment it finds ends as a
 * confirmed booking, a refund, or an item for staff. Every step claims or
 * locks the payment it settles, so it is safe beside webhooks, queue
 * deliveries, hold cleanup and another run. A step that fails doesn't stop
 * the others, but fails the run after them.
 */
export const reconcileLatePayments = Effect.fn(
  "latePaymentReconciliation.reconcile"
)(function* (input: { readonly now: Temporal.Instant }) {
  const logStepFailure = Effect.tapError((cause) =>
    Effect.logError("Late payment reconciliation step failed", { cause })
  );
  const steps = yield* Effect.all(
    {
      unreportedPayments: settleUnreportedPayments(input.now).pipe(
        logStepFailure
      ),
      stalledRecoveries: requeueStalledRecoveries(input.now).pipe(
        logStepFailure
      ),
      lateTransferPolls: wakeLateTransferPolls(input.now).pipe(logStepFailure),
    },
    { mode: "result" }
  );
  return yield* Effect.all({
    unreportedPayments: Effect.fromResult(steps.unreportedPayments),
    stalledRecoveries: Effect.fromResult(steps.stalledRecoveries),
    lateTransferPolls: Effect.fromResult(steps.lateTransferPolls),
  });
});
