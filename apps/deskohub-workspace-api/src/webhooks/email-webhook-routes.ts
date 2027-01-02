import {
  receivePostHogWebhook,
  receiveResendWebhook,
} from "@deskohub/workspace-backend";
import {
  emailWebhookRefusal,
  readEmailWebhookDelivery,
} from "@deskohub/workspace-backend/shared/backend/email/email-webhook-delivery";
import { StandaloneBackendHost } from "@deskohub/workspace-backend/standalone-backend-host";
import { Effect, Layer } from "effect";
import { webhookRoute } from "./webhook-route";

/**
 * POST /webhooks/resend: Resend delivery reports for customer confirmations
 * and campaign emails, verified over the exact body and Svix headers.
 */
const resendWebhookRoute = () =>
  webhookRoute({
    path: "/webhooks/resend",
    operation: "resendWebhook",
    failureMessage: "Resend webhook processing failed",
    handle: (request) =>
      readEmailWebhookDelivery(request, "resend").pipe(
        Effect.flatMap(receiveResendWebhook),
        Effect.mapError(emailWebhookRefusal),
        Effect.provide(StandaloneBackendHost)
      ),
  });

/**
 * POST /webhooks/posthog: PostHog's signal that some PostHog email status
 * changed. The poll of every pending delivery runs before the response, since
 * the service has no CPU once it answers.
 */
const postHogWebhookRoute = () =>
  webhookRoute({
    path: "/webhooks/posthog",
    operation: "postHogEmailWebhook",
    failureMessage: "PostHog webhook processing failed",
    handle: (request) =>
      readEmailWebhookDelivery(request, "posthog").pipe(
        Effect.flatMap(receivePostHogWebhook),
        Effect.mapError(emailWebhookRefusal),
        Effect.provide(StandaloneBackendHost)
      ),
  });

/**
 * The email providers' delivery webhooks on the `webhooks` service. The
 * receivers read their provider configuration per delivery.
 */
export const emailWebhookRoutes = () =>
  Layer.mergeAll(resendWebhookRoute(), postHogWebhookRoute());
