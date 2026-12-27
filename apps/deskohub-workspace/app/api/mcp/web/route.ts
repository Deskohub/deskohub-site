import { serveBrowserPassTools } from "@deskohub/workspace-backend/features/agent-tools/web-mcp";
import { Effect } from "effect";
import { serveBrowserPassRequest } from "@/features/agent-tools/browser-pass-request";
import { continueMutationsAfterDisconnect } from "@/shared/backend/workspace-http-api-route";
import {
  defineWorkspaceRoute,
  WorkspaceRouteFailure,
} from "@/shared/backend/workspace-route";
import { routeWebMcp } from "@/shared/rpc/web-mcp-gateway.server";

/**
 * WebMCP uses the current browser session. The remote MCP resource uses OAuth.
 * A started pass purchase runs on after its tab closes. The MCP server also
 * watches the request's own signal, so the handler gets a request without it.
 */
const handleLocalWebMcpRequest = continueMutationsAfterDisconnect(
  defineWorkspaceRoute(
    {
      operation: "agentToolsWebMcp",
      cancellation: "continue-after-disconnect",
      caller: "client",
    },
    (request: Request) =>
      serveBrowserPassRequest(request, (accountId) =>
        serveBrowserPassTools(request, accountId)
      ).pipe(
        Effect.mapError(
          WorkspaceRouteFailure.internal("The WebMCP request failed.")
        )
      )
  )
);

/**
 * Serves the request here, or forwards it through the EdgeGateway to the
 * Workspace API, as `WORKSPACE_WEB_MCP_TRANSPORT` selects.
 */
export const POST = (request: Request) =>
  routeWebMcp(request, handleLocalWebMcpRequest);
