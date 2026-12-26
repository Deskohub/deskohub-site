import {
  type MockPaymentCapability,
  type MockPaymentDecision,
  MockPaymentUnavailable,
  MockPaymentWebhookRefused,
  type NexiWebhookRequest,
  type WebhookPaymentAnalytics,
} from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import {
  answerFailure,
  logUnavailableFailure,
} from "../../shared/answer-unavailable";
import { collectCacheInvalidationQueuingFailures } from "../../shared/frontend-invalidation-queue";
import { sendPaymentAnalytics } from "./backend/analytics/captured-payment-analytics";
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
import { answerWebhookFailure, webhookFailure } from "./webhook-failure";

const mockPaymentsAllowed = checkoutPaymentMode("mock").pipe(
  Effect.map((mode) => mode === "mock"),
  Effect.catch((error) =>
    Effect.as(logUnavailableFailure("mock-payments-off", error), false)
  )
);

export const authorizeMockPaymentRpc = (
  capability: typeof MockPaymentCapability.Type
) =>
  authorizeMockPaymentSession(mockPaymentsAllowed, capability).pipe(
    answerFailure(() => new MockPaymentUnavailable())
  );

export const decideMockPaymentRpc = Effect.fnUntraced(function* ({
  decision,
  ...capability
}: typeof MockPaymentDecision.Type) {
  const returnUrl = yield* decideMockPaymentSession(
    mockPaymentsAllowed,
    capability,
    decision
  ).pipe(answerFailure(() => new MockPaymentUnavailable()));
  return returnUrl === undefined ? {} : { returnUrl };
});

export const processMockPaymentWebhookRpc = Effect.fnUntraced(function* (
  input: typeof NexiWebhookRequest.Type
) {
  if (!(yield* mockPaymentsAllowed)) {
    return yield* new MockPaymentWebhookRefused({
      failure: "inactive_provider",
      analytics: [],
    });
  }
  const analytics: (typeof WebhookPaymentAnalytics.Type)[] = [];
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
