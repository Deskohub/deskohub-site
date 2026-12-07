import {
  CheckoutQueuePublication,
  NexiWebhookRefused,
  type NexiWebhookRequest,
  nexiWebhookFailures,
  type WebhookPaymentAnalytics,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Schema } from "effect";
import type { QueuePublication } from "../../shared/backend/queue/queue-publisher";
import { collectCacheInvalidation } from "../../shared/cache-invalidation";
import type { ICheckoutAnalytics } from "./backend/analytics/checkout-analytics.service";
import {
  NexiWebhookProcessingError,
  NexiWebhookService,
} from "./backend/payment/nexi-webhook.service";
import { PaymentRefundService } from "./backend/payment/payment-refund.service";
import { PaymentRefundRepository } from "./backend/repositories/payment-refund.repository";
import { WebhookEventRepository } from "./backend/repositories/webhook-event.repository";
import { paymentSettlementRuntime } from "./checkout-payment-runtime";
import { paymentAnalytics } from "./reservation-payment-rpc";

type RecordedAnalytics = typeof WebhookPaymentAnalytics.Type;

/** Records the payment analytics a webhook produces, abandonment included. */
export const webhookAnalytics = (
  events: RecordedAnalytics[]
): ICheckoutAnalytics => ({
  ...paymentAnalytics(events),
  paymentAbandoned: ({ attempt, timestamp }) =>
    Effect.sync(() => {
      events.push({
        kind: "abandoned",
        attempt,
        timestamp: timestamp.toString(),
      });
    }),
});

export const encodePublications = (publications: readonly QueuePublication[]) =>
  Schema.decodeUnknownEffect(Schema.Array(CheckoutQueuePublication))(
    publications
  );

const failureOf = (errorCode: string) =>
  nexiWebhookFailures.find(
    (failure) => errorCode === `nexi_webhook_${failure}`
  ) ?? "transition_failed";

/**
 * Processes a Nexi notification with the reservation payment handlers.
 * Paid fulfillment and late-payment recovery are queued, not run: the
 * collected messages return to the caller, which publishes them. An order
 * kind without a handler here is refused before anything is written.
 */
export const processNexiWebhookRpc = Effect.fnUntraced(function* (
  input: typeof NexiWebhookRequest.Type
) {
  const analytics: RecordedAnalytics[] = [];
  const publications: QueuePublication[] = [];
  const webhook = NexiWebhookService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        WebhookEventRepository.Default,
        PaymentRefundService.Default.pipe(
          Layer.provide(PaymentRefundRepository.Default)
        )
      )
    ),
    Layer.provide(
      paymentSettlementRuntime({
        provider: "nexi",
        analytics: webhookAnalytics(analytics),
        publications,
      })
    )
  );
  return yield* collectCacheInvalidation(
    Effect.gen(function* () {
      const service = yield* NexiWebhookService;
      const result = yield* service.processNotification(input.notification);
      return {
        result,
        analytics,
        publications: yield* encodePublications(publications),
      };
    }).pipe(
      Effect.provide(webhook),
      Effect.catch(
        Effect.fnUntraced(function* (error) {
          if (!(error instanceof NexiWebhookProcessingError)) {
            yield* Effect.logError("Nexi webhook processing failed", {
              cause: error,
            });
          }
          const identity =
            error instanceof NexiWebhookProcessingError
              ? {
                  failure: failureOf(error.errorCode),
                  ...(error.eventId !== undefined && {
                    eventId: error.eventId,
                  }),
                  ...(error.orderId !== undefined && {
                    orderId: error.orderId,
                  }),
                }
              : { failure: "transition_failed" as const };
          return yield* new NexiWebhookRefused({
            ...identity,
            analytics,
            publications: yield* encodePublications(publications).pipe(
              Effect.orElseSucceed(() => [])
            ),
          });
        })
      )
    )
  );
});
