import {
  receivePostHogWebhook,
  receiveResendWebhook,
} from "@deskohub/workspace-backend";
import {
  emailWebhookRefusal,
  readEmailWebhookDelivery,
} from "@deskohub/workspace-backend/shared/backend/email/email-webhook-delivery";
import { ConfigProvider, Effect, Layer } from "effect";
import { webhookRoute } from "./webhook-route";

/**
 * POST /webhooks/resend: Resend delivery reports for customer confirmations
 * and campaign emails, verified over the exact body and Svix headers.
 */
const resendWebhookRoute = (configProvider: ConfigProvider.ConfigProvider) =>
  webhookRoute({
    path: "/webhooks/resend",
    operation: "resendWebhook",
    failureMessage: "Resend webhook processing failed",
    handle: (request) =>
      readEmailWebhookDelivery(request, "resend").pipe(
        Effect.flatMap(receiveResendWebhook),
        Effect.mapError(emailWebhookRefusal),
        Effect.provideService(ConfigProvider.ConfigProvider, configProvider)
      ),
  });

/**
 * POST /webhooks/posthog: PostHog's signal that some PostHog email status
 * changed. The poll of every pending delivery runs before the response, since
 * the service has no CPU once it answers.
 */
const postHogWebhookRoute = (configProvider: ConfigProvider.ConfigProvider) =>
  webhookRoute({
    path: "/webhooks/posthog",
    operation: "postHogEmailWebhook",
    failureMessage: "PostHog webhook processing failed",
    handle: (request) =>
      readEmailWebhookDelivery(request, "posthog").pipe(
        Effect.flatMap(receivePostHogWebhook),
        Effect.mapError(emailWebhookRefusal),
        Effect.provideService(ConfigProvider.ConfigProvider, configProvider)
      ),
  });

/**
 * The email providers' delivery webhooks on the `webhooks` service. The
 * receivers read their provider configuration per delivery, from the config
 * the service was built with.
 */
export const emailWebhookRoutes = () =>
  Layer.unwrap(
    Effect.gen(function* () {
      const configProvider = yield* ConfigProvider.ConfigProvider;
      return Layer.mergeAll(
        resendWebhookRoute(configProvider),
        postHogWebhookRoute(configProvider)
      );
    })
  );
