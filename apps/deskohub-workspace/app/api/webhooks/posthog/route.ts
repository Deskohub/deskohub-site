import { Effect, Layer, Option } from "effect";
import { NextResponse } from "next/server";
import { receiveEmailWebhookOnBackend } from "@/shared/backend/email/email-webhook-transport.server";
import { PostHogEmailDeliveryPolling } from "@/shared/backend/email/posthog-email-delivery-polling";
import {
  defineWebhookRoute,
  WebhookRefusal,
} from "@/shared/backend/service-route";
import { PostHogEmailWebhookConfig } from "@/shared/backend/webhooks/posthog-email-webhook.config";
import {
  type StandardWebhookRejection,
  verifyStandardWebhookRequest,
} from "@/shared/backend/webhooks/standard-webhook-signature";

/** An unsigned or forged request answers 401 and polls nothing. */
const rejectionCode = {
  "headers-missing": "posthog_webhook_headers_missing",
  "verification-failed": "posthog_webhook_verification_failed",
} satisfies Record<StandardWebhookRejection["reason"], string>;

export const maxDuration = 300;

/**
 * An unusable configuration or an unreadable body answers 500 so PostHog
 * delivers the signal again.
 */
const retryRefusal = (code: string, cause?: unknown) =>
  new WebhookRefusal({
    disposition: { kind: "retry", severity: "error" },
    code,
    cause,
  });

/**
 * A missing or unusable signing secret answers like any other failure, so an
 * unsigned caller can't tell whether this deployment checks signatures; PostHog
 * delivers the signal again once the secret is configured.
 */
const configurationRefusal = (code: string, cause?: unknown) =>
  new WebhookRefusal({
    disposition: { kind: "retry", severity: "error" },
    code,
    codeVisibility: "logs-only",
    cause,
  });

/**
 * Verifies PostHog's signal that the status of some PostHog email changed.
 * The signal names no message, so a verified request polls every pending
 * delivery; its payload is ignored.
 */
const receiveDeliveryStatusSignal = Effect.fn(
  "postHogEmailWebhook.receiveDeliveryStatusSignal"
)(function* (request: Request) {
  const { signingSecret } = yield* PostHogEmailWebhookConfig;
  if (!signingSecret) {
    return yield* configurationRefusal("posthog_webhook_secret_missing");
  }

  const webhook = yield* verifyStandardWebhookRequest(
    request,
    signingSecret
  ).pipe(
    Effect.catchTags({
      StandardWebhookBodyUnreadable: ({ cause }) =>
        Effect.fail(retryRefusal("posthog_webhook_body_unreadable", cause)),
      StandardWebhookSecretInvalid: ({ cause }) =>
        Effect.fail(
          configurationRefusal("posthog_webhook_secret_invalid", cause)
        ),
      StandardWebhookRejection: ({ reason, cause }) =>
        Effect.fail(
          new WebhookRefusal({
            disposition: { kind: "rejected", status: 401, severity: "error" },
            code: rejectionCode[reason],
            cause,
          })
        ),
    })
  );

  const polling = yield* PostHogEmailDeliveryPolling;
  const summary = yield* polling.poll("signal");
  yield* Effect.logInfo("PostHog email webhook poll completed", {
    webhookId: webhook.id,
    summary,
  });

  return {
    status: summary.outcome,
    reason: summary.outcome === "polled" ? summary.stoppedBy : undefined,
  };
});

/**
 * POST /api/webhooks/posthog
 *
 * Receives PostHog's email status signals.
 */
export const POST = defineWebhookRoute(
  {
    operation: "postHogEmailWebhook",
    failureMessage: "PostHog webhook processing failed",
  },
  Effect.fnUntraced(function* (request: Request) {
    const remote = yield* receiveEmailWebhookOnBackend(request, "posthog");
    if (Option.isSome(remote)) return remote.value;
    return yield* receiveDeliveryStatusSignal(request).pipe(
      Effect.provide(
        Layer.mergeAll(
          PostHogEmailWebhookConfig.Default,
          PostHogEmailDeliveryPolling.Live
        )
      )
    );
  })
);

/**
 * GET /api/webhooks/posthog
 *
 * Health check endpoint.
 */
export async function GET() {
  return NextResponse.json({
    status: "ok",
    endpoint: "/api/webhooks/posthog",
  });
}
