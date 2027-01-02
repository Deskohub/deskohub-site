import { agentTrafficProperties } from "@deskohub/workspace-domain/shared/agent-traffic/agent-traffic";
import { Effect, Layer } from "effect";
import { PostHog } from "posthog-node";
import { keepRuntimeAliveUntil } from "../../deployment/runtime-lifecycle";
import { previewHostConfiguration } from "../../preview-host-configuration";
import {
  type PostHogRuntimeConfig,
  postHogRuntimeConfig,
} from "../config/posthog.config";
import { runStandaloneWorkspaceEffect } from "../standalone-workspace-effect";
import {
  CurrentAgentTraffic,
  currentVisitorIdentity,
} from "../workspace-request-context";
import {
  type AnalyticsCaptureClient,
  AnalyticsEventDelivery,
} from "./analytics-event-delivery.service";
import {
  ServerAnalytics,
  ServerAnalyticsDeployment,
  ServerEventRequestContext,
} from "./server-analytics.service";
import { anonymousVisitor } from "./visitor-identity";

/**
 * The deployment's PostHog capture client; none without a project token. It
 * never evaluates feature flags, which have their own client. Each queued
 * event extends the serverless invocation (`keepRuntimeAliveUntil`) until a
 * debounced flush sends it, which covers an event the telemetry flush misses.
 */
const connectCaptureClient = ({
  ingestHost,
  projectToken,
}: PostHogRuntimeConfig): AnalyticsCaptureClient | undefined => {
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

/**
 * Server events delivered to the deployment's PostHog project on ordinary
 * hosts, read from configuration when the layer is built; dropped on installed
 * preview hosts and without a project token.
 */
export const WorkspaceAnalyticsEventDeliveryLayer = Layer.unwrap(
  Effect.gen(function* () {
    if (
      previewHostConfiguration(yield* Effect.context<never>()) !== undefined
    ) {
      return AnalyticsEventDelivery.Discarding;
    }
    const config = yield* postHogRuntimeConfig;
    return AnalyticsEventDelivery.layer(() => connectCaptureClient(config));
  })
);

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

const previewServerAnalyticsDeployment: ServerAnalyticsDeployment["Service"] = {
  environment: "preview",
  serviceName: "deskohub-workspace",
  serviceNamespace: "deskohub",
};

const workspaceServerAnalyticsDeploymentLayer = Layer.effect(
  ServerAnalyticsDeployment,
  Effect.flatMap(Effect.context<never>(), (services) =>
    previewHostConfiguration(services) !== undefined
      ? Effect.succeed(previewServerAnalyticsDeployment)
      : postHogRuntimeConfig
  )
);

/** Server analytics over the deployment's PostHog project. */
export const WorkspaceServerAnalyticsLayer = ServerAnalytics.Default.pipe(
  Layer.provide(
    Layer.mergeAll(
      WorkspaceAnalyticsEventDeliveryLayer,
      WorkspaceServerEventRequestContextLayer,
      workspaceServerAnalyticsDeploymentLayer
    )
  )
);
