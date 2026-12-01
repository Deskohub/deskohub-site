import "server-only";
// Registers the Next.js flag sources that the cowork passes gate decides over.
import "@/features/feature-flags/backend/workspace-feature-flag.service";

import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import { toClosedStandardJSONSchemaV1 } from "@deskohub/workspace-domain/shared/utils/closed-json-schema";
import { Effect, type Schema } from "effect";
import { customerPassesAgentScope } from "@/features/account/agent-scopes";
import { type AgentTool, hasAgentToolArgument } from "./agent-tool";

export const passFundingScope = {
  argument: "pass_id",
  scope: customerPassesAgentScope,
} as const;

/** Publish the ordinary input while the rollout is closed, and reject a stale funded call. */
export const withoutPassFunding = <R>(
  { scopeWhenArgument: _scope, call, ...tool }: AgentTool<R>,
  input?: Schema.Constraint
): AgentTool<R> => ({
  ...tool,
  input: input ? toClosedStandardJSONSchemaV1(input) : tool.input,
  call: (args, caller) =>
    hasAgentToolArgument(args, passFundingScope.argument)
      ? Effect.fail(AgentToolError.serviceUnavailable())
      : call(args, caller),
});

export {
  getFundedReservationUrl,
  passFundingField,
  quoteWithEntryPack,
  requireAgentPassesOpen,
} from "@deskohub/workspace-backend/features/agent-tools/pass-funding";
