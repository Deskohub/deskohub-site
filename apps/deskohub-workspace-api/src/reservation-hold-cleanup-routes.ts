import { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { ReservationHoldCleanupService } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup.service";
import { reservationHoldCleanupConsumer } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup-queue.service";
import { reservationHoldCleanupTopic } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup-topic";
import { UnpaidHoldRelease } from "@deskohub/workspace-backend/features/checkout/backend/holds/unpaid-hold-release.service";
import { ProviderPaymentFinalizationService } from "@deskohub/workspace-backend/features/checkout/backend/payment/provider-payment-finalization.service";
import {
  paymentFinalizationRuntime,
  paymentRecords,
} from "@deskohub/workspace-backend/features/checkout/checkout-payment-runtime";
import { containerPaymentChannel } from "@deskohub/workspace-backend/features/checkout/container-payment-channel";
import { ContainerDotypos } from "@deskohub/workspace-backend/shared/container-dotypos";
import { WorkerCacheInvalidation } from "@deskohub/workspace-backend/workers/cache-invalidation";
import { Effect, Layer } from "effect";
import {
  defineSweep,
  schedulerCronRoute,
  tasksQueueRoute,
} from "./worker-routes";

/**
 * Hold cleanup over the deployment's database, Dotypos, payment providers and
 * analytics. A payment it finds settles as an app checkout's does; outside
 * production it also reads the test payments a preview's website took. A
 * cancelled hold's reservation cache tags are queued for the website through
 * `WorkerCacheInvalidation`, which the Dotypos write invalidation finds in
 * the run's context.
 */
export const ReservationHoldCleanupLive = Layer.unwrap(
  Effect.map(
    paymentFinalizationRuntime({
      ...containerPaymentChannel,
      provider: "fallback",
    }),
    (payments) =>
      ReservationHoldCleanupService.Default.pipe(
        Layer.provide(
          Layer.mergeAll(
            UnpaidHoldRelease.Default,
            ProviderPaymentFinalizationService.Default,
            WorkspaceDatabaseAdvisoryLock.Default
          )
        ),
        Layer.provide(payments.layer),
        Layer.provide(paymentRecords),
        Layer.provide(ContainerDotypos)
      )
  )
).pipe(
  Layer.provideMerge(WorkerCacheInvalidation),
  Layer.provideMerge(WorkspaceDatabase.Default)
);

const holdSweepBatchLimit = 25;

/**
 * The expired-hold sweep, invoked by the `workspace-reservation-holds` Cloud
 * Scheduler job. Its dependencies, and with them the Dotypos, Nexi and
 * PostHog config, are built per run.
 */
export const reservationHoldsSweep = (
  cleanup: Layer.Layer<
    ReservationHoldCleanupService,
    unknown
  > = ReservationHoldCleanupLive
) =>
  defineSweep({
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

export const reservationHoldsRoute = (
  ...args: Parameters<typeof reservationHoldsSweep>
) => schedulerCronRoute(reservationHoldsSweep(...args));
