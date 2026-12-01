import "server-only";

import {
  type AnalyticsCaptureClient,
  AnalyticsEventDelivery,
  flushServerAnalytics,
} from "@deskohub/workspace-backend/shared/backend/analytics/analytics-event-delivery.service";
import { Effect } from "effect";
import { PostHog } from "posthog-node";
import { postHogRuntimeConfig } from "@/shared/backend/config/posthog.config";
import { runStandaloneWorkspaceEffect } from "@/shared/backend/standalone-workspace-effect";
import { keepRuntimeAliveUntil } from "@/shared/deployment/runtime-lifecycle";

export { flushServerAnalytics };

/** Whether this deployment sends server events at all. */
export const isServerAnalyticsEnabled = Boolean(
  postHogRuntimeConfig.projectToken
);

/**
 * The deployment's PostHog capture client. It never evaluates feature flags,
 * which have their own client. Each queued event extends the serverless
 * invocation (`keepRuntimeAliveUntil`) until a debounced flush sends it,
 * which covers an event the telemetry flush misses.
 */
const connectCaptureClient = (): AnalyticsCaptureClient | undefined => {
  const { ingestHost, projectToken } = postHogRuntimeConfig;
  if (!projectToken) return undefined;
  const client = new PostHog(projectToken, {
    host: ingestHost,
    waitUntil: keepRuntimeAliveUntil,
  });
  client.on("error", (cause) => {
    void Effect.logWarning("Server analytics delivery failed", { cause }).pipe(
      runStandaloneWorkspaceEffect("analytics.delivery")
    );
  });
  return client;
};

/** Server events delivered to the deployment's PostHog project. */
export const WorkspaceAnalyticsEventDeliveryLayer =
  AnalyticsEventDelivery.layer(connectCaptureClient);
