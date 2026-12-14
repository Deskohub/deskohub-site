import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { AccountingDocumentSnapshots } from "@deskohub/workspace-backend/features/accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "@deskohub/workspace-backend/features/accounting/accounting-snapshot-key.service";
import { CheckoutAnalyticsLive } from "@deskohub/workspace-backend/features/checkout/backend/analytics/checkout-analytics-live";
import { ReservationHoldCleanupService } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup.service";
import { reservationHoldCleanupConsumer } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup-queue.service";
import { reservationHoldCleanupTopic } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup-topic";
import { UnpaidHoldRelease } from "@deskohub/workspace-backend/features/checkout/backend/holds/unpaid-hold-release.service";
import { ProviderPaymentFinalizationService } from "@deskohub/workspace-backend/features/checkout/backend/payment/provider-payment-finalization.service";
import { LatePaymentRecoveryRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/late-payment-recovery.repository";
import { PaymentAttemptRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-attempt.repository";
import { PaymentLifecycleRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/qr-payment.repository";
import { queueServices } from "@deskohub/workspace-backend/features/checkout/checkout-payment-runtime";
import { fulfillingOrderHandlers } from "@deskohub/workspace-backend/features/checkout/fulfilling-order-handlers";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { ConfiguredCloudTasksPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import { ContainerDotypos } from "@deskohub/workspace-backend/shared/container-dotypos";
import { WorkerCacheInvalidation } from "@deskohub/workspace-backend/workers/cache-invalidation";
import { WorkerPaymentProviders } from "@deskohub/workspace-backend/workers/payment-provider";
import { Effect, Layer } from "effect";
import { schedulerCronRoute, tasksQueueRoute } from "./worker-routes";

/**
 * Hold cleanup over the deployment's database, Dotypos, payment providers and
 * analytics. A cancelled hold's reservation cache tags are queued for the
 * website through `WorkerCacheInvalidation`, which the Dotypos write
 * invalidation finds in the run's context.
 */
export const ReservationHoldCleanupLive =
  ReservationHoldCleanupService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        UnpaidHoldRelease.Default,
        ProviderPaymentFinalizationService.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              fulfillingOrderHandlers(),
              PaymentAttemptRepository.Default
            )
          ),
          Layer.provide(LatePaymentRecoveryRepository.Default),
          Layer.provide(queueServices(ConfiguredCloudTasksPublisher))
        ),
        QrPaymentRepository.Default,
        WorkspaceDatabaseAdvisoryLock.Default
      )
    ),
    Layer.provideMerge(
      Layer.mergeAll(
        WorkspaceReservationRepository.Default,
        PaymentLifecycleRepository.Default,
        CheckoutAnalyticsLive,
        WorkerPaymentProviders
      )
    ),
    Layer.provide(
      AccountingDocumentSnapshots.Default.pipe(
        Layer.provide(AccountingSnapshotKeyService.Default)
      )
    ),
    Layer.provide(ContainerDotypos),
    Layer.provideMerge(WorkerCacheInvalidation),
    Layer.provideMerge(WorkspaceDatabase.Default)
  );

const holdSweepBatchLimit = 25;

/**
 * The expired-hold sweep, invoked by the `workspace-reservation-holds` Cloud
 * Scheduler job. Its dependencies, and with them the Dotypos, Nexi and
 * PostHog config, are built per run.
 */
export const reservationHoldsRoute = (
  cleanup: Layer.Layer<
    ReservationHoldCleanupService,
    unknown
  > = ReservationHoldCleanupLive
) =>
  schedulerCronRoute({
    path: "/api/cron/workspace/reservation-holds",
    failureMessage: "Reservation hold cleanup failed",
    input: () => ({
      now: Temporal.Now.instant(),
      limit: holdSweepBatchLimit,
    }),
    run: (input) =>
      Effect.flatMap(ReservationHoldCleanupService, (service) =>
        service.sweepExpiredHolds(input)
      ).pipe(Effect.provide(cleanup)),
  });

/**
 * The tasks worker's scheduled hold cleanup: it cleans up the hold a task
 * names once that hold's deadline passed.
 */
export const reservationHoldCleanupRoute = (
  preview: boolean,
  cleanup: Layer.Layer<
    ReservationHoldCleanupService,
    unknown
  > = ReservationHoldCleanupLive
) =>
  tasksQueueRoute({
    path: "/api/queues/workspace/reservation-hold-cleanup",
    topic: reservationHoldCleanupTopic.topic,
    consume: reservationHoldCleanupConsumer(cleanup),
    preview,
  });
