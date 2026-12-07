import { Context, Data, Effect, Layer } from "effect";

interface IAgentToolAdmission {
  /**
   * Whether the client behind these request headers may call a tool now.
   * Fails when the rate limit can't be checked.
   */
  readonly isCallAllowed: (
    headers: Headers
  ) => Effect.Effect<boolean, AgentToolAdmissionError>;
}

export class AgentToolAdmission extends Context.Service<
  AgentToolAdmission,
  IAgentToolAdmission
>()("@deskohub-workspace/agent-tools/AgentToolAdmission") {
  /**
   * Admits every call. Only for a host whose edge already checked the per-IP
   * limit before forwarding the request, as the EdgeGateway's Vercel route
   * does for each `tools/call`.
   */
  static admittedAtEdge = Layer.succeed(this, {
    isCallAllowed: () => Effect.succeed(true),
  });
}

/** Why the rate limit couldn't be checked; the call is denied. */
export class AgentToolAdmissionError extends Data.TaggedError(
  "AgentToolAdmissionError"
)<{
  /** `rule-missing`: the project has no rule with the rate-limit ID. */
  readonly reason: "rule-missing" | "check-failed";
  readonly cause?: unknown;
}> {}
