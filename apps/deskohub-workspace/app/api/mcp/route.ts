import { answerAgentToolsMcp } from "@deskohub/workspace-backend/features/agent-tools/agent-tools-mcp";
import { RequestBudget } from "@deskohub/workspace-backend/shared/backend/request-budget/request-budget.service";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { CustomerAgentAuthorization } from "@/features/account/backend/auth/customer-agent-authorization.service";
import { AdministrationAgentToolsLive } from "@/features/administration-agent-tools/administration-agent-tools-live";
import { AgentToolFirewallAdmission } from "@/features/agent-tools/agent-tool-firewall-admission";
import { BundledAgentToolViewDocuments } from "@/features/agent-tools/agent-tool-view-documents";
import { CustomerAgentToolsLive } from "@/features/agent-tools/customer-agent-tools";
import { AgentTrafficAfterResponse } from "@/shared/backend/agent-traffic/agent-traffic-events";
import {
  defineWorkspaceRoute,
  WorkspaceRouteFailure,
} from "@/shared/backend/workspace-route";
import { routeAgentTools } from "@/shared/rpc/agent-tools-gateway.server";

/**
 * The customer MCP server (`answerAgentToolsMcp`): stateless Streamable
 * HTTP. POST carries every request; GET and DELETE, which only sessions use,
 * are answered with 405. Browsers may call it only from the host serving the
 * request. Each tool call is counted by the caller's agent category.
 */
const handleLocalMcpRequest = defineWorkspaceRoute(
  {
    operation: "agentToolsMcp",
    cancellation: "interrupt-on-disconnect",
    caller: "client",
  },
  (request: Request) =>
    answerAgentToolsMcp(request).pipe(
      Effect.provide(
        Layer.mergeAll(
          CustomerAgentToolsLive,
          AdministrationAgentToolsLive,
          AgentToolFirewallAdmission,
          AgentTrafficAfterResponse,
          BundledAgentToolViewDocuments,
          CustomerAgentAuthorization.Default,
          RequestBudget.Live,
          WorkspaceDatabase.Default
        )
      ),
      Effect.mapError(WorkspaceRouteFailure.internal("The MCP request failed."))
    )
);

/**
 * Serves the request here, or forwards it through the EdgeGateway to the
 * Workspace API, as `WORKSPACE_AGENT_TOOLS_TRANSPORT` selects. A forwarded
 * tool call passes the Vercel Firewall's per-IP limit first.
 */
const handleMcpRequest = (request: Request) =>
  routeAgentTools(request, handleLocalMcpRequest);

export {
  handleMcpRequest as DELETE,
  handleMcpRequest as GET,
  handleMcpRequest as POST,
};
