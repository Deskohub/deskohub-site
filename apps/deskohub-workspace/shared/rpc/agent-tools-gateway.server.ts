import "server-only";

import { AgentToolAdmission } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-admission.service";
import { getToolCalls } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-mcp-authorization";
import { refuseAgentToolCalls } from "@deskohub/workspace-backend/features/agent-tools/agent-tool-mcp-handler";
import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import { readMcpRequest } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-mcp-messages";
import { Effect, Option } from "effect";
import { AgentToolFirewallAdmission } from "@/features/agent-tools/agent-tool-firewall-admission";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import {
  exchangeFailureStatus,
  exchangeRequest,
  exchangeResponse,
  exchangeResponseHeaders,
} from "./edge-gateway-forward.server";
import { agentToolsBackend } from "./workspace-backend-preview.server";
import {
  withWorkspaceRpcClient,
  workspaceRpcCaller,
} from "./workspace-rpc-client.server";

/**
 * The Vercel Firewall's per-IP limit, checked before a tool call leaves for
 * the Workspace API, which reads no Vercel Firewall. A refused call is
 * answered here as the MCP server answers it.
 */
const refusedAtEdge = (request: Request) =>
  readMcpRequest(request).pipe(
    Effect.flatMap((mcpRequest) =>
      getToolCalls(mcpRequest.messages).length === 0
        ? Effect.succeedNone
        : AgentToolAdmission.pipe(
            Effect.flatMap((admission) =>
              admission.isCallAllowed(request.headers)
            ),
            Effect.map((allowed) =>
              allowed
                ? Option.none<Response>()
                : refuseAgentToolCalls(mcpRequest, AgentToolError.rateLimited())
            ),
            Effect.orElseSucceed(() =>
              refuseAgentToolCalls(
                mcpRequest,
                AgentToolError.serviceUnavailable()
              )
            )
          )
    ),
    Effect.provide(AgentToolFirewallAdmission)
  );

/** The MCP exchange the transport setting selects. */
export const forwardAgentTools = Effect.fnUntraced(
  function* (request: Request, local: (request: Request) => Promise<Response>) {
    const { transport, preview } = yield* agentToolsBackend;
    if (transport === "local") {
      // Interruptible: a disconnect interrupts the run, and the local
      // handler stops with the request's own signal.
      return yield* Effect.promise((_signal) => local(request));
    }
    const refused = yield* refusedAtEdge(request);
    if (Option.isSome(refused)) return refused.value;
    const exchange = yield* exchangeRequest(request, "agent-tools");
    const result = yield* withWorkspaceRpcClient(
      workspaceRpcCaller(request),
      preview,
      (client) => client.forward(exchange)
    );
    return exchangeResponse(
      request,
      result.status,
      exchangeResponseHeaders(result.headers),
      result.body
    );
  },
  Effect.catchTags({
    GatewaySurfaceRejected: (error) =>
      Effect.succeed(
        new Response(null, { status: exchangeFailureStatus(error) })
      ),
    ExchangeBodyTooLarge: (error) =>
      Effect.succeed(
        new Response(null, { status: exchangeFailureStatus(error) })
      ),
  }),
  Effect.orElseSucceed(() => new Response(null, { status: 503 }))
);

/**
 * Serves an MCP request in-process, or forwards it through the EdgeGateway
 * to the Workspace API, as `WORKSPACE_AGENT_TOOLS_TRANSPORT` selects.
 */
export const routeAgentTools = (
  request: Request,
  local: (request: Request) => Promise<Response>
) =>
  runWorkspaceEffect("agentTools.transport", {
    boundary: "route",
    // A client that disconnects interrupts the exchange in either mode.
    signal: request.signal,
  })(
    forwardAgentTools(request, local)
  );
