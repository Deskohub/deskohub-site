import {
  EmailWebhookRefused,
  EmailWebhookRpcs,
  type PostHogEmailWebhookRequest,
  type ResendWebhookRequest,
} from "@deskohub/workspace-rpc";
import { Config, Effect, Layer, Option, Redacted } from "effect";
import { answerFailure } from "./shared/answer-unavailable";
import { ingestDeliveryReport } from "./shared/backend/email/delivery-reports";
import { ResendWebhookConfig } from "./shared/backend/email/resend-webhook.config";
import { verifyStandardWebhookRequest } from "./shared/backend/webhooks/standard-webhook-signature";
import { deploymentStageConfig } from "./shared/deployment/deployment-stage.config";
import { standaloneDeliveryReportHandlers } from "./workers/email-delivery-report-handlers";
import { WorkerPostHogEmailDeliveryPolling } from "./workers/posthog-email-delivery-polling";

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

/** Keeps a refusal already worded; any other failure refuses with `code`. */
const orRefused = (code: string) =>
  answerFailure(
    (error) =>
      error instanceof EmailWebhookRefused
        ? error
        : new EmailWebhookRefused({ status: 500, code, logsOnly: true }),
    (error) => error instanceof EmailWebhookRefused
  );

/**
 * Verifies a Resend delivery report over its exact body and Svix headers and
 * applies it. A missing configuration or a report a handler could not apply
 * yet refuses with 500, so Resend delivers it again; any other refusal is a
 * 400.
 */
export const receiveResendWebhook = (input: typeof ResendWebhookRequest.Type) =>
  ingestDeliveryReport(
    signedRequest(input, ["svix-id", "svix-timestamp", "svix-signature"]),
    standaloneDeliveryReportHandlers
  ).pipe(
    Effect.tapError((error) =>
      Effect.logError("Resend webhook refused", {
        code: error.errorCode,
        eventId: error.eventId,
        cause: error,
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
    orRefused("resend_webhook_configuration_failed")
  );

const verifyAndPollPostHog = Effect.fnUntraced(function* (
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

/**
 * Verifies PostHog's Standard Webhooks signal that some PostHog email status
 * changed, then polls every pending delivery before answering. Unsigned or
 * forged signals refuse with 401; a missing configuration, an unreadable body
 * or a failed poll refuses with 500, so PostHog signals again.
 */
export const receivePostHogWebhook = (
  input: typeof PostHogEmailWebhookRequest.Type
) =>
  verifyAndPollPostHog(input).pipe(
    orRefused("posthog_webhook_processing_failed")
  );

export const EmailWebhookRpcHandlers = EmailWebhookRpcs.toLayer({
  "EmailWebhooks.receiveResend": receiveResendWebhook,
  "EmailWebhooks.receivePostHog": receivePostHogWebhook,
});
