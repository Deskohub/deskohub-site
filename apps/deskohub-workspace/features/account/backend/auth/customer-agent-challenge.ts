import {
  buildCustomerAgentChallenge,
  type CustomerAgentChallengeReason,
} from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-challenge";
import { Effect } from "effect";

export type { CustomerAgentChallengeReason } from "@deskohub/workspace-backend/features/account/backend/auth/customer-agent-challenge";

/**
 * The OAuth resource-server challenge for a refused agent request. It points
 * the agent at the protected-resource metadata of the customer MCP server, so
 * a client without a usable token can discover the authorization server.
 */
export const customerAgentChallenge = (reason: CustomerAgentChallengeReason) =>
  Effect.promise(() => import("@/features/account/server/auth.server")).pipe(
    Effect.flatMap(({ customerMcpResource }) =>
      buildCustomerAgentChallenge(reason, customerMcpResource)
    ),
    Effect.withSpan("customerAgentChallenge")
  );
