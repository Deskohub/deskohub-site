import {
  EmailWebhookRefused,
  EmailWebhookRpcs,
  type PostHogEmailWebhookRequest,
  type ResendWebhookRequest,
} from "@deskohub/workspace-rpc";
import { Config, Effect, Layer, Option, Redacted } from "effect";
import { WorkspaceDatabase } from "./db/database.service";
import { CampaignDeliveryStatusService } from "./features/email-campaigns/backend/campaign-delivery-status.service";
import {
  DeliveryReportError,
  ingestDeliveryReport,
} from "./shared/backend/email/delivery-reports";
import { ResendWebhookConfig } from "./shared/backend/email/resend-webhook.config";
import { verifyStandardWebhookRequest } from "./shared/backend/webhooks/standard-webhook-signature";
import { deploymentStageConfig } from "./shared/deployment/deployment-stage.config";
import { workerDeliveryReportHandlers } from "./workers/email-delivery-report-handlers";
import { WorkerPostHogEmailDeliveryPolling } from "./workers/posthog-email-delivery-polling";
import { WorkerReservationFulfillmentLive } from "./workers/reservation-fulfillment-live";

const signedRequest = (
  input: typeof ResendWebhookRequest.Type,
  headers: readonly [id: string, timestamp: string, signature: string]
): Pick<Request, "headers" | "text"> => {
  const values = [input.id, input.timestamp, input.signature];
  const requestHeaders = new Headers();
  headers.forEach((name, index) => {
    const value = values[index];
    if (value != null) requestHeaders.set(name, value);
  });
  return {
    headers: requestHeaders,
    text: async () => {
      if (input.body === null) throw new Error("Unreadable webhook body");
      return input.body;
    },
  };
};

const resendConfig = Layer.effect(
  ResendWebhookConfig,
  Effect.gen(function* () {
    const apiKey = yield* Config.option(Config.Redacted("EMAIL_API_KEY"));
    const webhookSecret = yield* Config.Redacted("RESEND_WEBHOOK_SECRET").pipe(
      Config.withDefault(Redacted.make(""))
    );
    return {
      apiKey: Option.map(apiKey, Redacted.value).pipe(Option.getOrUndefined),
      webhookSecret: Redacted.value(webhookSecret),
      deploymentEnvironment: yield* deploymentStageConfig,
    };
  })
);

const deliveryHandlers = Layer.mergeAll(
  WorkerReservationFulfillmentLive,
  CampaignDeliveryStatusService.Default
).pipe(Layer.provideMerge(WorkspaceDatabase.Default));

const receiveResend = (input: typeof ResendWebhookRequest.Type) =>
  ingestDeliveryReport(
    signedRequest(input, ["svix-id", "svix-timestamp", "svix-signature"]),
    workerDeliveryReportHandlers.map((handler) => ({
      category: handler.category,
      receive: (report) =>
        handler.receive(report).pipe(
          Effect.provide(deliveryHandlers),
          Effect.mapError((error) =>
            error._tag === "DeliveryReportError" ||
            error._tag === "DeliveryRequestError"
              ? error
              : new DeliveryReportError({
                  errorCode: "resend_webhook_processing_failed",
                  message: "Resend delivery handler dependencies failed.",
                  eventId: report.eventId,
                })
          )
        ),
    }))
  ).pipe(
    Effect.tapError((error) =>
      Effect.logError("Resend webhook refused", {
        code: error.errorCode,
        eventId: error.eventId,
      })
    ),
    Effect.mapError(
      (error) =>
        new EmailWebhookRefused({
          status:
            error._tag === "DeliveryReportError" ||
            error.errorCode === "resend_webhook_api_key_missing" ||
            error.errorCode === "resend_webhook_secret_missing"
              ? 500
              : 400,
          code: error.errorCode,
        })
    ),
    Effect.provide(resendConfig),
    Effect.mapError((error) =>
      error instanceof EmailWebhookRefused
        ? error
        : new EmailWebhookRefused({
            status: 500,
            code: "resend_webhook_configuration_failed",
            logsOnly: true,
          })
    )
  );

const receivePostHog = Effect.fnUntraced(function* (
  input: typeof PostHogEmailWebhookRequest.Type
) {
  const secret = yield* Config.Redacted(
    "POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET"
  ).pipe(Config.withDefault(Redacted.make("")));
  const trimmed = Redacted.value(secret).trim();
  if (!trimmed) {
    return yield* new EmailWebhookRefused({
      status: 500,
      code: "posthog_webhook_secret_missing",
      logsOnly: true,
    });
  }
  const webhook = yield* verifyStandardWebhookRequest(
    signedRequest(input, [
      "webhook-id",
      "webhook-timestamp",
      "webhook-signature",
    ]),
    Redacted.make(trimmed)
  ).pipe(
    Effect.mapError((error) => {
      switch (error._tag) {
        case "StandardWebhookRejection":
          return new EmailWebhookRefused({
            status: 401,
            code:
              error.reason === "headers-missing"
                ? "posthog_webhook_headers_missing"
                : "posthog_webhook_verification_failed",
          });
        case "StandardWebhookSecretInvalid":
          return new EmailWebhookRefused({
            status: 500,
            code: "posthog_webhook_secret_invalid",
            logsOnly: true,
          });
        case "StandardWebhookBodyUnreadable":
          return new EmailWebhookRefused({
            status: 500,
            code: "posthog_webhook_body_unreadable",
          });
      }
    })
  );
  const summary = yield* Effect.flatMap(
    WorkerPostHogEmailDeliveryPolling,
    (polling) => polling.poll("signal")
  ).pipe(Effect.provide(WorkerPostHogEmailDeliveryPolling.Live));
  yield* Effect.logInfo("PostHog email webhook poll completed", {
    webhookId: webhook.id,
    summary,
  });
  return summary.outcome === "polled" && summary.stoppedBy !== undefined
    ? { status: summary.outcome, reason: summary.stoppedBy }
    : { status: summary.outcome };
});

export const EmailWebhookRpcHandlers = EmailWebhookRpcs.toLayer({
  "EmailWebhooks.receiveResend": receiveResend,
  "EmailWebhooks.receivePostHog": (input) =>
    receivePostHog(input).pipe(
      Effect.mapError((error) =>
        error instanceof EmailWebhookRefused
          ? error
          : new EmailWebhookRefused({
              status: 500,
              code: "posthog_webhook_processing_failed",
              logsOnly: true,
            })
      )
    ),
});
