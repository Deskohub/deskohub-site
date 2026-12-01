import { Effect, Layer, Option } from "effect";
import { NextResponse } from "next/server";
import {
  NexiWebhookProcessingError,
  NexiWebhookService,
  nexiWebhookRefusal,
  nexiWebhookResultLogFields,
  nexiWebhookServiceLive,
} from "@/features/checkout/backend/payment";
import { processNexiWebhookOnBackend } from "@/features/checkout/backend/payment/nexi-webhook-transport.server";
import { paymentProviderSettings } from "@/features/checkout/backend/payment/payment-provider-selection";
import { VercelQueuePublisher } from "@/shared/backend/queue/vercel-queue-publisher";
import { defineWebhookRoute } from "@/shared/backend/service-route";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { isParsedJson } from "@/shared/utils/parsed-json";

const processWebhookRequest = Effect.fn("processNexiWebhookRequest")(function* (
  request: Request
) {
  const parseFailed = (cause: unknown) =>
    new NexiWebhookProcessingError({
      errorCode: "nexi_webhook_parse_failed",
      message: "Nexi webhook request body was not valid JSON.",
      cause,
    });
  const payload = yield* Effect.tryPromise({
    try: () => request.json(),
    catch: parseFailed,
  }).pipe(
    // The body stays out of the error, as it stays out of the logs.
    Effect.filterOrFail(isParsedJson, () =>
      parseFailed(new Error("The parsed body isn't a JSON value."))
    )
  );
  yield* Effect.logInfo("Nexi webhook request body parsed");

  const remote = yield* processNexiWebhookOnBackend(payload);
  const result = Option.isSome(remote)
    ? remote.value
    : yield* Effect.flatMap(NexiWebhookService, (webhooks) =>
        webhooks.processNotification(payload)
      ).pipe(
        Effect.provide(
          nexiWebhookServiceLive.pipe(Layer.provide(VercelQueuePublisher))
        )
      );
  yield* Effect.annotateLogsScoped(nexiWebhookResultLogFields(result));
  yield* Effect.logInfo("Nexi webhook request processed");

  return result;
}, Effect.scoped);

/**
 * POST /api/webhooks/nexi
 *
 * Receives Nexi payment notifications and verifies payment state server-side.
 */
export const POST = defineWebhookRoute(
  {
    operation: "nexiWebhook",
    failureMessage: "Nexi webhook processing failed",
  },
  (request) =>
    processWebhookRequest(request).pipe(
      Effect.tap((result) =>
        Effect.logInfo("Nexi webhook response ready", { result })
      ),
      // Local service construction failures keep their own route handling.
      Effect.mapError((error) =>
        error instanceof NexiWebhookProcessingError
          ? nexiWebhookRefusal(error)
          : error
      )
    )
);

/**
 * GET /api/webhooks/nexi
 *
 * Health check endpoint.
 */
export async function GET() {
  return NextResponse.json({
    status: "ok",
    endpoint: "/api/webhooks/nexi",
    paymentProvider: (
      await runWorkspaceEffect("checkout.payment-provider-settings")(
        paymentProviderSettings
      )
    ).mode,
  });
}
