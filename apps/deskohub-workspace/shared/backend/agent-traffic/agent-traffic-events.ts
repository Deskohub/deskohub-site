import "server-only";

import {
  type AgentTrafficEvent,
  AgentTrafficEvents,
} from "@deskohub/workspace-backend/shared/backend/agent-traffic/agent-traffic-events";
import { Effect, Layer } from "effect";
import { WorkspaceServerAnalyticsLayer } from "@/shared/backend/analytics/server-analytics.service";
import {
  defineWorkspaceTask,
  runWorkspaceEffectAfterResponse,
} from "@/shared/backend/workspace-effect";

/** Agent traffic events delivered through the deployment's analytics. */
const AgentTrafficEventsLive = AgentTrafficEvents.Default.pipe(
  Layer.provide(WorkspaceServerAnalyticsLayer)
);

/**
 * Records the event. This work runs after the response, so its run sends the
 * event before it settles.
 */
const recordAfterResponse = (input: AgentTrafficEvent) =>
  Effect.flatMap(AgentTrafficEvents, (events) => events.record(input)).pipe(
    Effect.provide(AgentTrafficEventsLive)
  );

/** Records the event after the current response is sent. */
export const scheduleAgentTrafficEvent = (input: AgentTrafficEvent) =>
  runWorkspaceEffectAfterResponse(
    "agent-traffic.capture",
    recordAfterResponse(input)
  );

/**
 * Records the event now and sends it before settling; for the proxy's own
 * after-response callback, which no response follows.
 */
export const recordAgentTrafficEvent = defineWorkspaceTask(
  "agent-traffic.capture",
  recordAfterResponse
);
