import { RequestBudget } from "@deskohub/workspace-backend/shared/backend/request-budget/request-budget.service";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CustomerAgentAuthorization } from "@/features/account/backend/auth/customer-agent-authorization.service";
import { AdministrationAgentAccess } from "@/features/administration-agent-tools/administration-agent-access";
import { AdministrationAgentToolsLive } from "@/features/administration-agent-tools/administration-agent-tools-live";
import { AgentToolAdmission } from "@/features/agent-tools/agent-tool-admission.service";
import { identifyAgentToolClient } from "@/features/agent-tools/agent-tool-client";
import { answerAgentToolMcpRequest } from "@/features/agent-tools/agent-tool-mcp-handler";
import { readMcpRequest } from "@/features/agent-tools/agent-tool-mcp-messages";
import {
  customerAgentCatalog,
  needsAgentPassCatalog,
} from "@/features/agent-tools/customer-agent-catalog";
import { CustomerAgentToolsLive } from "@/features/agent-tools/customer-agent-tools";
import { CoworkPassesReleaseGate } from "@/features/passes/backend/cowork-passes-release-gate";
import {
  defineWorkspaceRoute,
  WorkspaceRouteFailure,
} from "@/shared/backend/workspace-route";

/**
 * The customer MCP server: stateless Streamable HTTP. POST carries every
 * request; GET and DELETE, which only sessions use, are answered with 405.
 * Browsers may call it only from the host serving the request. Every client
 * sees every tool, with the instructions for them, as `customerAgentCatalog`
 * lists them: ChatGPT's `start_reservation` only links the prefilled
 * reservation page. Signed-in
 * tools need a bearer access token from the Workspace OAuth server; a call
 * without a usable one is answered with an OAuth challenge. Each tool call
 * is counted by the caller's agent category.
 *
 * An administrator's agent also sees the administration tools, after the
 * customer tools, when its token carries the administration scope and its
 * account holds the administrator grant at that moment. When the grant
 * can't be checked the request is answered with 503, never with the tools.
 */
const handleMcpRequest = defineWorkspaceRoute(
  {
    operation: "agentToolsMcp",
    cancellation: "interrupt-on-disconnect",
    caller: "client",
  },
  (request: Request) =>
    readMcpRequest(request).pipe(
      Effect.flatMap((mcpRequest) => {
        const client = identifyAgentToolClient(mcpRequest);
        return (
          needsAgentPassCatalog(mcpRequest)
            ? CoworkPassesReleaseGate.isOpen
            : Effect.succeed(false)
        ).pipe(
          Effect.flatMap((passes) =>
            answerAgentToolMcpRequest({
              ...customerAgentCatalog.forClient(client, passes),
              // Appended after the customer tools, never adapted per client.
              callerTools: AdministrationAgentAccess.forCaller,
              client,
              request: mcpRequest,
            })
          )
        );
      }),
      Effect.catchTag("AdministrationAgentAccessUnavailable", () =>
        Effect.succeed(
          new Response(null, {
            status: 503,
            headers: { "cache-control": "no-store", "retry-after": "5" },
          })
        )
      ),
      Effect.provide(
        Layer.mergeAll(
          CustomerAgentToolsLive,
          AdministrationAgentToolsLive,
          AgentToolAdmission.Default,
          CustomerAgentAuthorization.Default,
          RequestBudget.Live,
          WorkspaceDatabase.Default
        )
      ),
      Effect.mapError(WorkspaceRouteFailure.internal("The MCP request failed."))
    )
);

export {
  handleMcpRequest as DELETE,
  handleMcpRequest as GET,
  handleMcpRequest as POST,
};
