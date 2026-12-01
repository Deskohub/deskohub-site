import { LatePaymentRecoveryService } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-recovery.service";
import { latePaymentRecoveryTopic } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-recovery-queue.service";
import { processLatePaymentRecoveryMessage } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-recovery-queue-consumer";
import { StandaloneFeatureFlagSourcesLayer } from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
import { LatePaymentRecoveryWorkerLive } from "@deskohub/workspace-backend/workers/late-payment-recovery-live";
import { WorkerReservationFulfillmentLive } from "@deskohub/workspace-backend/workers/reservation-fulfillment-live";
import { Effect, Layer } from "effect";
import { tasksQueueRoute } from "./worker-routes";

const RecoveryLive = LatePaymentRecoveryWorkerLive.pipe(
  Layer.provide(WorkerReservationFulfillmentLive),
  Layer.provide(StandaloneFeatureFlagSourcesLayer)
);

/**
 * The tasks worker's late-payment recovery queue handler, fed by the
 * `workspace-late-payment-recovery` Cloud Tasks queue. It accepts only the
 * tasks invoker's Google-signed OIDC token. The recovery layer, and with it
 * the database, Dotypos, calendar, and PostHog config, is built per task.
 */
export const latePaymentRecoveryRoute = (
  preview: boolean,
  recovery: Layer.Layer<LatePaymentRecoveryService, unknown> = RecoveryLive
) =>
  tasksQueueRoute({
    path: "/api/queues/workspace/late-payment-recovery",
    topic: latePaymentRecoveryTopic.topic,
    consume: latePaymentRecoveryTopic.consume((message) =>
      processLatePaymentRecoveryMessage(message).pipe(
        Effect.provide(recovery)
      )
    ),
    preview,
  });
