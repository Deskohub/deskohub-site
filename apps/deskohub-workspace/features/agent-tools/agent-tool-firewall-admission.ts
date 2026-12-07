import {
  AgentToolAdmission,
  AgentToolAdmissionError,
} from "@deskohub/workspace-backend/features/agent-tools/agent-tool-admission.service";
import { checkRateLimit } from "@vercel/firewall";
import { Effect, Layer } from "effect";

/**
 * The Vercel Firewall rate-limit rule that bounds tool calls per client IP.
 * The Workspace Vercel project defines it.
 */
const agentToolCallRateLimitId = "agent-tool-call";

/**
 * Admits calls the rule allows. A missing rule or an unreachable firewall
 * fails closed, as CLI authentication admission does, so tools never run
 * without the per-IP limit.
 */
export const AgentToolFirewallAdmission = Layer.succeed(AgentToolAdmission, {
  isCallAllowed: (headers) =>
    Effect.tryPromise({
      try: () => checkRateLimit(agentToolCallRateLimitId, { headers }),
      catch: (cause) =>
        new AgentToolAdmissionError({ reason: "check-failed", cause }),
    }).pipe(
      Effect.filterOrFail(
        ({ error }) => error !== "not-found",
        () => new AgentToolAdmissionError({ reason: "rule-missing" })
      ),
      Effect.map(
        ({ error, rateLimited }) => !rateLimited && error !== "blocked"
      ),
      Effect.tapError((error) =>
        Effect.logError("Agent tool rate limit could not be checked", {
          rateLimitId: agentToolCallRateLimitId,
          reason: error.reason,
          cause: error.cause,
        })
      ),
      Effect.withSpan("AgentToolAdmission.isCallAllowed")
    ),
});
