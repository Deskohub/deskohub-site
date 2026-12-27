import {
  type MockPaymentCapability,
  type MockPaymentDecision,
  MockPaymentUnavailable,
  MockPaymentWebhookRefused,
  type NexiWebhookRequest,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { answerFailure } from "../../shared/answer-unavailable";
import { collectCacheInvalidationQueuingFailures } from "../../shared/frontend-invalidation-queue";
import {
  paymentAnalytics,
  type RecordedPaymentAnalytics,
  sendPaymentAnalytics,
} from "./backend/analytics/captured-payment-analytics";
import {
  authorizeMockPaymentSession,
  decideMockPaymentSession,
} from "./backend/payment/mock-payment-provider";
import {
  MockPaymentWebhookError,
  MockPaymentWebhookService,
} from "./backend/payment/mock-payment-webhook.service";
import { testPaymentsAllowed } from "./backend/payment/payment-provider-selection";
import { PaymentRefundService } from "./backend/payment/payment-refund.service";
import { PaymentRefundRepository } from "./backend/repositories/payment-refund.repository";
import { WebhookEventRepository } from "./backend/repositories/webhook-event.repository";
import { paymentSettlementRuntime } from "./checkout-payment-runtime";
import { answerWebhookFailure, webhookFailure } from "./webhook-failure";

export const authorizeMockPaymentRpc = (
  capability: typeof MockPaymentCapability.Type
) =>
  authorizeMockPaymentSession(testPaymentsAllowed, capability).pipe(
    answerFailure(() => new MockPaymentUnavailable())
  );

export const decideMockPaymentRpc = Effect.fnUntraced(function* ({
  decision,
  ...capability
}: typeof MockPaymentDecision.Type) {
  const returnUrl = yield* decideMockPaymentSession(
    testPaymentsAllowed,
    capability,
    decision
  ).pipe(answerFailure(() => new MockPaymentUnavailable()));
  return returnUrl === undefined ? {} : { returnUrl };
});

export const processMockPaymentWebhookRpc = Effect.fnUntraced(function* (
  input: typeof NexiWebhookRequest.Type
) {
  if (!(yield* testPaymentsAllowed)) {
    return yield* new MockPaymentWebhookRefused({
      failure: "inactive_provider",
      analytics: [],
    });
  }
  const analytics: RecordedPaymentAnalytics[] = [];
  const webhook = MockPaymentWebhookService.layer(testPaymentsAllowed).pipe(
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
        analytics: paymentAnalytics(analytics),
      })
    )
  );
  return yield* collectCacheInvalidationQueuingFailures(
    Effect.gen(function* () {
      const service = yield* MockPaymentWebhookService;
      const result = yield* service.processNotification(input.notification);
      return {
        result,
        analytics: [],
      };
    }).pipe(
      Effect.provide(webhook),
      answerWebhookFailure(
        (error) =>
          new MockPaymentWebhookRefused({
            ...(error instanceof MockPaymentWebhookError
              ? webhookFailure(error.failure, error)
              : { failure: "transition_failed" }),
            analytics: [],
          })
      ),
      sendPaymentAnalytics(analytics)
    )
  );
});
