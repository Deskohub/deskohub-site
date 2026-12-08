import {
  NexiWebhookRefused,
  type NexiWebhookRequest,
  nexiWebhookFailures,
  type WebhookPaymentAnalytics,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { publishQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import type { QueuePublication } from "../../shared/backend/queue/queue-publisher";
import { collectCacheInvalidationQueuingFailures } from "../../shared/frontend-invalidation-queue";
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

const failureOf = (errorCode: string) =>
  nexiWebhookFailures.find(
    (failure) => errorCode === `nexi_webhook_${failure}`
  ) ?? "transition_failed";

/**
 * Processes a Nexi notification with the reservation and pass-purchase
 * payment handlers. Reservation fulfillment and late-payment recovery are
 * queued, not run: the collected messages are published once processing has
 * finished, refused or not, to the `QueuePublisher` the handler runs with.
 * A processed notification returns its cache tags; a refused one queues them
 * for the website itself. An order kind without a handler here is refused
 * before anything is written.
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
  return yield* collectCacheInvalidationQueuingFailures(
    Effect.gen(function* () {
      const service = yield* NexiWebhookService;
      const result = yield* service.processNotification(input.notification);
      return {
        result,
        analytics,
        publications: [],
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
          yield* publishQueuePublications(publications).pipe(Effect.ignore);
          return yield* new NexiWebhookRefused({
            ...identity,
            analytics,
            publications: [],
          });
        })
      ),
      // Messages of a processed webhook that cannot be published refuse it,
      // as the website's replay failing did, so the provider retries.
      Effect.tap(() =>
        publishQueuePublications(publications).pipe(
          Effect.mapError(
            () =>
              new NexiWebhookRefused({
                failure: "transition_failed",
                analytics,
                publications: [],
              })
          )
        )
      )
    )
  );
});
