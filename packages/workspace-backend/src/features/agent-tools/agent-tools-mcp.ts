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

/**
 * The customer MCP server: stateless Streamable HTTP. Every client sees
 * every tool, with the instructions for them, as `customerAgentCatalog`
 * lists them: ChatGPT's `start_reservation` only links the prefilled
 * reservation page. Signed-in tools need a bearer access token from the
 * Workspace OAuth server; a call without a usable one is answered with an
 * OAuth challenge.
 *
 * An administrator's agent also sees the administration tools, after the
 * customer tools, when its token carries the administration scope and its
 * account holds the administrator grant at that moment. When the grant
 * can't be checked the request is answered with 503, never with the tools.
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
    Effect.catchTag("AdministrationAgentAccessUnavailable", () =>
      Effect.succeed(
        new Response(null, {
          status: 503,
          headers: { "cache-control": "no-store", "retry-after": "5" },
        })
      )
    )
  );

export const answerAgentToolsMcp = (request: Request) =>
  answerAgentToolsMcpWithCustomerTools(request, (tool) => tool);
