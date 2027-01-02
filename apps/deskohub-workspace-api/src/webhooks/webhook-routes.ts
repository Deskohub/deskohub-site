import { Layer } from "effect";
import { analyticsWarehouseRoutes } from "./analytics-warehouse-route";
import { cloudinaryWebhookRoutes } from "./cloudinary-webhook-route";
import { emailWebhookRoutes } from "./email-webhook-routes";
import { paymentWebhookRoutes } from "./payment-webhook-routes";
import { reservationWebhookRoutes } from "./reservation-webhook-route";
import { savedCardWebhookRoutes } from "./saved-card-webhook-route";

/**
 * The public routes of the `webhooks` service: provider webhooks and the
 * PostHog warehouse pull. Each route authenticates its caller itself (a
 * provider signature, shared secret or bearer token); Cloud Run lets every
 * request through to this service only.
 */
export const webhookRoutes = () =>
  Layer.mergeAll(
    paymentWebhookRoutes(),
    savedCardWebhookRoutes(),
    emailWebhookRoutes(),
    reservationWebhookRoutes(),
    cloudinaryWebhookRoutes(),
    analyticsWarehouseRoutes()
  );
