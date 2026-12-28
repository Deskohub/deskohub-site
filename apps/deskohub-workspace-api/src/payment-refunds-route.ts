import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import {
  PaymentRefundService,
  refundBatchOverrunWorstCase,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-refund.service";
import { PaymentRefundRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-refund.repository";
import {
  WorkerPaymentProviders,
  workerPaymentLookupWorstCaseDuration,
} from "@deskohub/workspace-backend/workers/payment-provider";
import { Duration, Effect, Layer } from "effect";
import { defineSweep, schedulerCronRoute } from "./worker-routes";

const RefundsLive = PaymentRefundService.Default.pipe(
  Layer.provide(
    Layer.mergeAll(PaymentRefundRepository.Default, WorkerPaymentProviders)
  ),
  Layer.provide(WorkspaceDatabase.Default)
);

/**
 * The `workspace-payment-refunds` Cloud Scheduler job's attempt deadline,
 * which Cloud Run's request timeout matches, as Vercel's `maxDuration` did.
 */
const attemptDeadline = Duration.seconds(300);

/** Time the deadline keeps for the cold start and the response. */
const startupAndResponseHeadroom = Duration.seconds(25);

/**
 * Time the batch may spend claiming, looking up, and recording. It starts a
 * lookup only while one exhausting every provider retry still ends within it,
 * and at the budget it interrupts whatever is still running and releases those
 * claims. Uninterruptible transaction phases and releases can still run for
 * up to `refundBatchOverrunWorstCase` (35 seconds with the database pool's
 * 15-second connection and 10-second query timeouts), so the budget leaves
 * that and the headroom: 300 - 35 - 25 = 240 seconds, and the batch returns
 * within 275 seconds.
 */
const lookupBudget = Duration.millis(
  Duration.toMillis(attemptDeadline) -
    Duration.toMillis(refundBatchOverrunWorstCase) -
    Duration.toMillis(startupAndResponseHeadroom)
);

/**
 * At about 100 paid attempts a day, the 30-day window holds about 3,000
 * recent payments; 150 checks an hour re-check each within a day while Nexi
 * answers normally. While every lookup times out, a run checks about 44
 * attempts and leaves the rest unclaimed for the next run.
 */
const refundBatchLimit = 150;

/**
 * The hourly refund reconciliation, invoked by the `workspace-payment-refunds`
 * Cloud Scheduler job. It re-reads the provider orders of paid attempts
 * awaiting a refund and of recent payments not yet fully refunded, and
 * records any refund an operator made in the Nexi back office. Only the
 * deployment stage, for the Nexi lookup worst case, is read at startup; the
 * provider and database layers are built per run.
 */
export const paymentRefundsSweep = (
  refunds: Layer.Layer<PaymentRefundService, unknown> = RefundsLive
) =>
  Effect.map(workerPaymentLookupWorstCaseDuration, (worstCaseLookupDuration) =>
    defineSweep({
      path: "/api/cron/workspace/payment-refunds",
      failureMessage: "Payment refund reconciliation failed",
      input: () => ({
        limit: refundBatchLimit,
        budget: lookupBudget,
        worstCaseLookupDuration,
      }),
      run: (input) =>
        Effect.flatMap(PaymentRefundService, (service) =>
          service.reconcileRefunds(input)
        ).pipe(Effect.provide(refunds)),
    })
  );

export const paymentRefundsRoute = (
  ...args: Parameters<typeof paymentRefundsSweep>
) => Layer.unwrap(Effect.map(paymentRefundsSweep(...args), schedulerCronRoute));
