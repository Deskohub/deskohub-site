import "server-only";

import {
  ServerAnalytics,
  ServerAnalyticsDeployment,
  type ServerEventProperties,
  ServerEventRequestContext,
} from "@deskohub/workspace-backend/shared/backend/analytics/server-analytics.service";
import { Effect, Layer } from "effect";
import { agentTrafficProperties } from "@/shared/agent-traffic/agent-traffic";
import { postHogRuntimeConfig } from "@/shared/backend/config/posthog.config";
import {
  CurrentAgentTraffic,
  currentVisitorIdentity,
} from "@/shared/backend/workspace-request-context";
import { WorkspaceAnalyticsEventDeliveryLayer } from "./analytics-event-delivery.service";
import { anonymousVisitor } from "./visitor-identity";

export { ServerAnalytics, type ServerEventProperties };

/**
 * The Workspace request's agent traffic and consented visitor. Work outside
 * any request serves no visitor.
 */
export const WorkspaceServerEventRequestContextLayer = Layer.succeed(
  ServerEventRequestContext,
  {
    agentTraffic: Effect.map(CurrentAgentTraffic, agentTrafficProperties),
    visitor: currentVisitorIdentity.pipe(
      Effect.orElseSucceed(() => anonymousVisitor)
    ),
  }
);

/** Server analytics over the deployment's PostHog project. */
export const WorkspaceServerAnalyticsLayer = ServerAnalytics.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceAnalyticsEventDeliveryLayer,
      WorkspaceServerEventRequestContextLayer,
      Layer.succeed(ServerAnalyticsDeployment, postHogRuntimeConfig)
    )
  )
);
