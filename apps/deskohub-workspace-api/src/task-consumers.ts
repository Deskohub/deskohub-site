import { paidFulfillmentRedelivery } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-consumer";
import { paidFulfillmentTopic } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import type { LatePaymentRecoveryService } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-recovery.service";
import { latePaymentRecoveryTopic } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-recovery-queue.service";
import { processLatePaymentRecoveryMessage } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-recovery-queue-consumer";
import type { AutomationUnitProcessor } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-unit-processor.service";
import { automationUnitTopic } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-unit-queue.service";
import { processAutomationUnitMessage } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/automation-unit-queue-consumer";
import type { QueueConsumer } from "@deskohub/workspace-backend/shared/backend/queue/queue-consumer";
import type { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Layer } from "effect";

/** Handles one decoded paid-fulfillment message with cache invalidation in context. */
export type PaidFulfillmentMessageProcessor = (message: {
  readonly orderId: WorkspaceReservationId;
}) => Effect.Effect<unknown, unknown, CacheInvalidation>;

/**
 * Decodes and processes `workspace-email-automation-unit` deliveries over an
 * explicitly supplied processor layer, built per delivery.
 */
export const emailAutomationUnitConsumer = (
  processor: Layer.Layer<AutomationUnitProcessor, unknown>
): QueueConsumer<never> =>
  automationUnitTopic.consume((message) =>
    processAutomationUnitMessage(message).pipe(Effect.provide(processor))
  );

/**
 * Decodes and processes `workspace-paid-fulfillment` deliveries with the
 * topic's redelivery policy over an explicitly supplied processor and
 * cache-invalidation layer.
 */
export const paidFulfillmentConsumer = (
  process: PaidFulfillmentMessageProcessor,
  cacheInvalidation: Layer.Layer<CacheInvalidation, unknown>
): QueueConsumer<never> =>
  paidFulfillmentTopic.consume(
    (message) => process(message).pipe(Effect.provide(cacheInvalidation)),
    paidFulfillmentRedelivery
  );

/**
 * Decodes and processes `workspace-late-payment-recovery` deliveries over an
 * explicitly supplied recovery layer and cache-invalidation layer, built per
 * delivery.
 */
export const latePaymentRecoveryConsumer = (
  recovery: Layer.Layer<LatePaymentRecoveryService, unknown>,
  cacheInvalidation: Layer.Layer<CacheInvalidation, unknown>
): QueueConsumer<never> =>
  latePaymentRecoveryTopic.consume((message) =>
    processLatePaymentRecoveryMessage(message).pipe(
      Effect.provide(Layer.merge(recovery, cacheInvalidation))
    )
  );
