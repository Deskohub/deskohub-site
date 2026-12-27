import { identifyAgentToolClient } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-client";
import { readMcpRequest } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-mcp-messages";
import { Effect } from "effect";
import { AdministrationAgentAccess } from "../administration-agent-tools/administration-agent-access";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import type { AgentTool } from "./agent-tool";
import { answerAgentToolMcpRequest } from "./agent-tool-mcp-handler";
import {
  type CustomerAgentTool,
  customerAgentCatalog,
  needsAgentPassCatalog,
} from "./customer-agent-catalog";

const retryLater = Effect.sync(
  () =>
    new Response(null, {
      status: 503,
      headers: { "cache-control": "no-store", "retry-after": "5" },
    })
);

/**
 * The customer MCP server uses stateless Streamable HTTP. The customer
 * catalog selects tools and instructions per client and sales release.
 * ChatGPT's `start_reservation` only links the prefilled
 * reservation page. Signed-in tools need a bearer access token from the
 * Workspace OAuth server; a call without a usable one is answered with an
 * OAuth challenge.
 *
 * An administrator's agent also sees the administration tools, after the
 * customer tools, when its token carries the administration scope and its
 * account holds the administrator grant at that moment. When the grant
 * can't be checked the request is answered with 503, never with the tools.
 * So is a request whose access token can't be checked for now: a 401 would
 * tell the agent to sign the customer in again.
 */
export const answerAgentToolsMcpWithCustomerTools = <R>(
  request: Request,
  prepareTool: (tool: CustomerAgentTool) => AgentTool<R>
) =>
  readMcpRequest(request).pipe(
    Effect.flatMap((mcpRequest) => {
      const client = identifyAgentToolClient(mcpRequest);
      return (
        needsAgentPassCatalog(mcpRequest)
          ? CoworkPassesReleaseGate.isOpen
          : Effect.succeed(false)
      ).pipe(
        Effect.flatMap((passes) => {
          const listing = customerAgentCatalog.forClient(client, passes);
          return answerAgentToolMcpRequest({
            ...listing,
            tools: listing.tools.map(prepareTool),
            // Appended after the customer tools, never adapted per client.
            callerTools: AdministrationAgentAccess.forCaller,
            client,
            request: mcpRequest,
          });
        })
      );
    }),
    Effect.catchTags({
      AdministrationAgentAccessUnavailable: () => retryLater,
      CustomerAgentAuthorizationError: ({ failureCode }) =>
        Effect.logError("An agent access token couldn't be checked", {
          failureCode,
        }).pipe(Effect.andThen(retryLater)),
    })
  );

export const answerAgentToolsMcp = (request: Request) =>
  answerAgentToolsMcpWithCustomerTools(request, (tool) => tool);
