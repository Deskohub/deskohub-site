import {
  leaveWithdrawalToSchedule,
  matchPaidFulfillmentMessage,
  type PaidFulfillmentMessage,
  paidFulfillmentTopic,
} from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import type { ReservationHoldCleanupService } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup.service";
import { reservationHoldCleanupConsumer } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup-queue.service";
import type { LatePaymentRecoveryService } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-recovery.service";
import type { AutomationUnitProcessor } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-unit-processor.service";
import {
  PreviewTaskPublication,
  previewWorkerPublisher,
  publishPreviewTask,
} from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publication";
import type { QueueConsumer } from "@deskohub/workspace-backend/shared/backend/queue/queue-consumer";
import {
  QueueMessageSendError,
  QueuePublisher,
} from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import type { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import { QueuedCacheInvalidation } from "@deskohub/workspace-backend/shared/frontend-invalidation-queue";
import { PreviewExternalProviders } from "@deskohub/workspace-backend/shared/preview-external-providers";
import { PreviewReservationHoldCleanup } from "@deskohub/workspace-backend/workers/reservation-hold-cleanup";
import { ownDataFields } from "@deskohub/workspace-cloud-run/data-fields";
import { Effect, Layer, Option, Predicate } from "effect";
import type { PreviewQueueTaskTopic } from "./preview-queue-task";
import {
  emailAutomationUnitConsumer,
  latePaymentRecoveryConsumer,
  paidFulfillmentConsumer,
} from "./task-consumers";

/** The exact ordinary consumer map accepted by `previewTaskWorker`. */
type PreviewApplicationConsumers = Readonly<
  Record<PreviewQueueTaskTopic, QueueConsumer<never>>
>;

/**
 * Explicitly supplied, testable feature dependencies for the four ordinary
 * per-PR preview queue consumers. No live provider layers are defaulted here.
 */
export interface PreviewApplicationConsumerDependencies {
  readonly emailAutomationUnit: Layer.Layer<AutomationUnitProcessor, unknown>;
  /** Fulfills paid orders. A preview settles withdrawals in the request. */
  readonly paidFulfillment: (
    message: Extract<PaidFulfillmentMessage, { readonly _tag: "PaidOrder" }>
  ) => Effect.Effect<unknown, unknown, CacheInvalidation>;
  readonly latePaymentRecovery: Layer.Layer<
    LatePaymentRecoveryService,
    unknown
  >;
  readonly reservationHoldCleanup: Layer.Layer<
    ReservationHoldCleanupService,
    unknown,
    CacheInvalidation
  >;
}

const PreviewOnlyQueuePublisher = Layer.succeed(QueuePublisher, {
  publish: (publication) =>
    Effect.flatMap(Effect.serviceOption(PreviewTaskPublication), (preview) =>
      Option.isSome(preview)
        ? publishPreviewTask(preview.value, publication)
        : Effect.fail(new QueueMessageSendError({ topic: publication.topic }))
    ),
});

/**
 * Only the active preview request can publish a worker’s invalidations.
 * Without it, refuse publication before reading any environment settings.
 */
const PreviewWorkerCacheInvalidation: Layer.Layer<CacheInvalidation> =
  QueuedCacheInvalidation.pipe(Layer.provide(PreviewOnlyQueuePublisher));

/**
 * A queue delivery carries its own verified installation. Read it when the
 * consumer builds, leaving an absent host as a retryable setup failure.
 */
export const PreviewWorkerHoldCleanup = Layer.fresh(
  PreviewReservationHoldCleanup.pipe(
    Layer.provide(
      Layer.merge(
        previewWorkerPublisher(paidFulfillmentTopic.topic),
        Layer.effect(
          PreviewExternalProviders,
          Effect.serviceOption(PreviewExternalProviders).pipe(
            Effect.flatMap(Effect.fromOption)
          )
        )
      )
    )
  )
);

// Copy exactly the four application dependencies before building the map.
// The cache publisher always comes from the current preview request.
const checkedDependencies = (
  dependencies: PreviewApplicationConsumerDependencies
) => {
  const fields = ownDataFields(dependencies);
  if (
    !fields ||
    Object.keys(fields).length !== 4 ||
    !Object.hasOwn(fields, "emailAutomationUnit") ||
    !Object.hasOwn(fields, "paidFulfillment") ||
    !Object.hasOwn(fields, "latePaymentRecovery") ||
    !Object.hasOwn(fields, "reservationHoldCleanup") ||
    !Layer.isLayer(fields.emailAutomationUnit) ||
    !Predicate.isFunction(fields.paidFulfillment) ||
    !Layer.isLayer(fields.latePaymentRecovery) ||
    !Layer.isLayer(fields.reservationHoldCleanup)
  ) {
    throw new TypeError("Invalid preview application consumers");
  }
  return fields;
};

/**
 * Builds the exact ordinary consumer map accepted by `previewTaskWorker` from
 * explicitly supplied feature dependencies, with no default live providers,
 * no fallback to another environment, and no cron, Fio, campaign-send, or
 * cache-invalidation consumer.
 */
export const previewApplicationConsumers = (
  dependencies: PreviewApplicationConsumerDependencies
): PreviewApplicationConsumers => {
  const validated = checkedDependencies(dependencies);
  return Object.freeze({
    "workspace-email-automation-unit": emailAutomationUnitConsumer(
      validated.emailAutomationUnit
    ),
    "workspace-paid-fulfillment": paidFulfillmentConsumer(
      matchPaidFulfillmentMessage({
        PaidOrder: validated.paidFulfillment,
        RecordedWithdrawal: leaveWithdrawalToSchedule,
      }),
      PreviewWorkerCacheInvalidation
    ),
    "workspace-late-payment-recovery": latePaymentRecoveryConsumer(
      validated.latePaymentRecovery,
      PreviewWorkerCacheInvalidation
    ),
    "workspace-reservation-hold-cleanup": reservationHoldCleanupConsumer(
      validated.reservationHoldCleanup.pipe(
        Layer.provideMerge(PreviewWorkerCacheInvalidation)
      )
    ),
  });
};
