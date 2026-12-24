import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "../db/database.service";
import { CheckoutAnalyticsLive } from "../features/checkout/backend/analytics/checkout-analytics-live";
import { FioAccountPollRepository } from "../features/checkout/backend/fio/fio-account-poll.repository";
import { fioPollWake } from "../features/checkout/backend/fio/fio-poll-queue";
import { PaidFulfillmentQueueService } from "../features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { reconcileLatePayments } from "../features/checkout/backend/payment/late-payment-reconciliation";
import { LatePaymentRecoveryQueueService } from "../features/checkout/backend/payment/late-payment-recovery-queue.service";
import { OrderPaymentHandlers } from "../features/checkout/backend/payment/order-payment-handlers.service";
import { ProviderPaymentFinalizationService } from "../features/checkout/backend/payment/provider-payment-finalization.service";
import { makeReservationOrderPaymentHandler } from "../features/checkout/backend/payment/reservation-order-payment-handler";
import { LatePaymentRecoveryRepository } from "../features/checkout/backend/repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "../features/checkout/backend/repositories/payment-attempt.repository";
import { livePaymentLifecycleRepository } from "../features/checkout/backend/repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "../features/checkout/backend/repositories/qr-payment.repository";
import { UnreportedPaymentRepository } from "../features/checkout/backend/repositories/unreported-payment.repository";
import { findOrderKind } from "../features/order/backend/order-kind";
import { WorkspaceReservationRepository } from "../features/reservation/backend/workspace-reservation.repository";
import { WorkspaceServerAnalyticsLayer } from "../shared/backend/analytics/workspace-server-analytics";
import { ConfiguredCloudTasksPublisher } from "../shared/backend/queue/configured-cloud-tasks-publisher";
import { WorkerPaymentProviders } from "./payment-provider";

/**
 * Settles reservations through the queues alone: fulfillment and recovery
 * each run on the tasks worker, and the paid-fulfillment job picks up an
 * order whose message can't be queued.
 */
const reservationPaymentHandler = Layer.effect(
  OrderPaymentHandlers,
  Effect.gen(function* () {
    const fulfillments = yield* PaidFulfillmentQueueService;
    const recoveries = yield* LatePaymentRecoveryQueueService;
    const database = yield* Effect.context<WorkspaceDatabase>();
    const reservation = yield* makeReservationOrderPaymentHandler({
      fulfill: (orderId) => fulfillments.enqueue({ orderId }),
      enqueueRecovery: recoveries.enqueue,
    });
    return OrderPaymentHandlers.make({ reservation }, (orderId) =>
      findOrderKind(orderId).pipe(Effect.provideContext(database))
    );
  })
).pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceReservationRepository.Default,
      livePaymentLifecycleRepository
    )
  )
);

const LatePaymentReconciliationLive =
  ProviderPaymentFinalizationService.Default.pipe(
    Layer.provide(PaymentAttemptRepository.Default),
    Layer.provideMerge(
      Layer.mergeAll(
        reservationPaymentHandler,
        WorkerPaymentProviders,
        UnreportedPaymentRepository.Default,
        QrPaymentRepository.Default,
        fioPollWake.pipe(Layer.provide(FioAccountPollRepository.Default)),
        CheckoutAnalyticsLive.pipe(Layer.provide(WorkspaceServerAnalyticsLayer))
      )
    )
  ).pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        PaidFulfillmentQueueService.Default,
        LatePaymentRecoveryQueueService.Default,
        LatePaymentRecoveryRepository.Default
      )
    ),
    Layer.provide(ConfiguredCloudTasksPublisher),
    Layer.provideMerge(WorkspaceDatabase.Default)
  );

/** The late-payment reconciliation over the worker's services, built per run. */
export const runWorkerLatePaymentReconciliation = (input: {
  readonly now: Temporal.Instant;
}) =>
  reconcileLatePayments(input).pipe(
    Effect.provide(LatePaymentReconciliationLive)
  );
