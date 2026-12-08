import {
  type MockPaymentCapability,
  type MockPaymentDecision,
  MockPaymentUnavailable,
  MockPaymentWebhookRefused,
  type NexiWebhookRequest,
  type WebhookPaymentAnalytics,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { publishQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import type { QueuePublication } from "../../shared/backend/queue/queue-publisher";
import { collectCacheInvalidationQueuingFailures } from "../../shared/frontend-invalidation-queue";
import {
  authorizeMockPaymentSession,
  decideMockPaymentSession,
} from "./backend/payment/mock-payment-provider";
import {
  MockPaymentWebhookError,
  MockPaymentWebhookService,
} from "./backend/payment/mock-payment-webhook.service";
import { PaymentRefundService } from "./backend/payment/payment-refund.service";
import { PaymentRefundRepository } from "./backend/repositories/payment-refund.repository";
import { WebhookEventRepository } from "./backend/repositories/webhook-event.repository";
import {
  checkoutPaymentMode,
  paymentSettlementRuntime,
} from "./checkout-payment-runtime";
import { webhookAnalytics } from "./nexi-webhook-rpc";

const mockPaymentsAllowed = checkoutPaymentMode("mock").pipe(
  Effect.map((mode) => mode === "mock"),
  Effect.orElseSucceed(() => false)
);

export const authorizeMockPaymentRpc = (
  capability: typeof MockPaymentCapability.Type
) =>
  authorizeMockPaymentSession(mockPaymentsAllowed, capability).pipe(
    Effect.mapError(() => new MockPaymentUnavailable())
  );

export const decideMockPaymentRpc = Effect.fnUntraced(function* ({
  decision,
  ...capability
}: typeof MockPaymentDecision.Type) {
  const returnUrl = yield* decideMockPaymentSession(
    mockPaymentsAllowed,
    capability,
    decision
  ).pipe(Effect.mapError(() => new MockPaymentUnavailable()));
  return returnUrl === undefined ? {} : { returnUrl };
});

export const processMockPaymentWebhookRpc = Effect.fnUntraced(function* (
  input: typeof NexiWebhookRequest.Type
) {
  if (!(yield* mockPaymentsAllowed)) {
    return yield* new MockPaymentWebhookRefused({
      failure: "inactive_provider",
      analytics: [],
      publications: [],
    });
  }
  const analytics: (typeof WebhookPaymentAnalytics.Type)[] = [];
  const publications: QueuePublication[] = [];
  const webhook = MockPaymentWebhookService.layer(mockPaymentsAllowed).pipe(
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
        provider: "mock",
        analytics: webhookAnalytics(analytics),
        publications,
      })
    )
  );
  return yield* collectCacheInvalidationQueuingFailures(
    Effect.gen(function* () {
      const service = yield* MockPaymentWebhookService;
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
          if (!(error instanceof MockPaymentWebhookError)) {
            yield* Effect.logError("Mock payment webhook processing failed", {
              cause: error,
            });
          }
          const identity =
            error instanceof MockPaymentWebhookError
              ? {
                  failure: error.failure,
                  ...(error.eventId !== undefined && {
                    eventId: error.eventId,
                  }),
                  ...(error.orderId !== undefined && {
                    orderId: error.orderId,
                  }),
                }
              : { failure: "transition_failed" as const };
          yield* publishQueuePublications(publications).pipe(Effect.ignore);
          return yield* new MockPaymentWebhookRefused({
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
              new MockPaymentWebhookRefused({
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
