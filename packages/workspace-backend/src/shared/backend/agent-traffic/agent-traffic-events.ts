import {
  type AgentTraffic,
  agentTrafficProperties,
} from "@deskohub/workspace-domain/shared/agent-traffic/agent-traffic";
import { Context, Effect, Layer } from "effect";
import {
  ServerAnalytics,
  type ServerEventProperties,
} from "../analytics/server-analytics.service";

export interface AgentTrafficEvent {
  readonly event:
    | "agent page request"
    | "agent tool call"
    | "bot protection rejection";
  readonly traffic: AgentTraffic;
  /** Low-cardinality context; never a user agent, header value, or IP. */
  readonly properties: ServerEventProperties;
  readonly timestamp: Temporal.Instant;
}

/**
 * Agent traffic events, captured without any person: every event gets its
 * own random distinct ID and creates no person profile, whatever the
 * client's analytics consent.
 */
export class AgentTrafficEvents extends Context.Service<
  AgentTrafficEvents,
  { readonly record: (event: AgentTrafficEvent) => Effect.Effect<void> }
>()("@deskohub-workspace/agent-traffic/AgentTrafficEvents") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const analytics = yield* ServerAnalytics;
      return {
        record: ({ event, traffic, properties, timestamp }) =>
          analytics.capture({
            name: event,
            subject: {
              kind: "anonymous",
              agentTraffic: agentTrafficProperties(traffic),
            },
            properties,
            timestamp,
          }),
      };
    })
  );
}
