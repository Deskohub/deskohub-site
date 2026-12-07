import { Effect, Layer, Option } from "effect";
import {
  MockPaymentWebhookError,
  MockPaymentWebhookService,
  mockPaymentWebhookServiceLive,
} from "@/features/checkout/backend/payment/mock-payment-webhook.service";
import { processMockPaymentWebhookOnBackend } from "@/features/checkout/backend/payment/mock-payment-webhook-transport.server";
import { paymentProviderSettings } from "@/features/checkout/backend/payment/payment-provider-selection";
import { paymentWebhookDisposition } from "@/features/checkout/backend/payment/payment-webhook-disposition";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import {
  defineWebhookRoute,
  WebhookRefusal,
} from "@/shared/backend/service-route";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { isParsedJson } from "@/shared/utils/parsed-json";

const processMockWebhookRequest = Effect.fn("processMockPaymentWebhookRequest")(
  function* (request: Request) {
    const payload = yield* Effect.tryPromise(() => request.json()).pipe(
      Effect.filterOrFail(isParsedJson),
      Effect.mapError(
        () =>
          new MockPaymentWebhookError({
            errorCode: "mock_webhook_parse_failed",
            failure: "parse_failed",
            message: "Mock payment webhook request body was not valid JSON.",
          })
      )
    );
    const remote = yield* processMockPaymentWebhookOnBackend(payload);
    if (Option.isSome(remote)) return remote.value;
    return yield* Effect.flatMap(MockPaymentWebhookService, (webhooks) =>
      webhooks.processNotification(payload)
    ).pipe(
      Effect.provide(
        mockPaymentWebhookServiceLive.pipe(Layer.provide(VercelQueuePublisher))
      )
    );
  }
);

const handleMockPaymentWebhook = defineWebhookRoute(
  {
    operation: "mockPaymentWebhook",
    failureMessage: "Mock payment webhook processing failed",
  },
  (request) =>
    processMockWebhookRequest(request).pipe(
      Effect.mapError((error) =>
        error instanceof MockPaymentWebhookError
          ? new WebhookRefusal({
              disposition: paymentWebhookDisposition[error.failure],
              code: error.errorCode,
              details: { eventId: error.eventId, orderId: error.orderId },
              cause: error.cause,
            })
          : error
      )
    )
);

export const POST = async (request: Request) =>
  (
    await runWorkspaceEffect("checkout.payment-provider-settings")(
      paymentProviderSettings
    )
  ).mockEnabled
    ? handleMockPaymentWebhook(request)
    : new Response(null, { status: 404 });
