import {
  AnalyticsEventDelivery,
  type AnalyticsEventMessage,
} from "@deskohub/workspace-backend/shared/backend/analytics/analytics-event-delivery.service";
import { ServerAnalyticsDeployment } from "@deskohub/workspace-backend/shared/backend/analytics/server-analytics.service";
import type { PostHogRuntimeConfig } from "@deskohub/workspace-backend/shared/backend/config/posthog.config";
import { Effect, Layer } from "effect";
import {
  ServerAnalytics,
  WorkspaceServerEventRequestContextLayer,
} from "./server-analytics.service";

export const serverAnalyticsTestConfig: PostHogRuntimeConfig = {
  environment: "development",
  ingestHost: "https://ingest.posthog.example",
  serviceName: "workspace-test",
  serviceNamespace: "deskohub-test",
};

/**
 * The real server analytics over a delivery that records each event as
 * PostHog would receive it, before the SDK's own fields.
 */
export const recordServerAnalytics = (
  config: PostHogRuntimeConfig = serverAnalyticsTestConfig
) => {
  const messages: AnalyticsEventMessage[] = [];
  const layer = ServerAnalytics.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AnalyticsEventDelivery, {
          send: (message) => Effect.sync(() => void messages.push(message)),
        }),
        Layer.succeed(ServerAnalyticsDeployment, config),
        WorkspaceServerEventRequestContextLayer
      )
    )
  );
  return { layer, messages };
};
