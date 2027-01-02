import { StandaloneBackendHost } from "@deskohub/workspace-backend/standalone-backend-host";
import { WorkerPostHogEmailDeliveryPolling } from "@deskohub/workspace-backend/workers/posthog-email-delivery-polling";
import { Effect, Layer } from "effect";
import { schedulerCronRoute } from "./worker-routes";

/**
 * The safety net for PostHog email statuses, invoked by the
 * `workspace-posthog-email-deliveries` Cloud Scheduler job: polls the
 * deliveries whose next status read is due, whether or not PostHog's webhook
 * signalled a change. The polling layer, and with it the PostHog, database,
 * and fulfillment config, is built per run.
 */
export const postHogEmailDeliveriesRoute = (
  polling: Layer.Layer<
    WorkerPostHogEmailDeliveryPolling,
    unknown
  > = WorkerPostHogEmailDeliveryPolling.Live.pipe(
    Layer.provide(StandaloneBackendHost)
  )
) =>
  schedulerCronRoute({
    path: "/api/cron/workspace/posthog-email-deliveries",
    failureMessage: "PostHog email delivery polling failed",
    input: () => ({ trigger: "schedule" as const }),
    run: (input) =>
      Effect.flatMap(WorkerPostHogEmailDeliveryPolling, (service) =>
        service.poll(input.trigger)
      ).pipe(Effect.provide(polling)),
  });
