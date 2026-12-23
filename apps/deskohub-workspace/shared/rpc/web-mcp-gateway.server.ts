import "server-only";

import { refusedBrowserRequest } from "@deskohub/workspace-backend/features/agent-tools/web-mcp";
import { Effect, Option } from "effect";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { publicUrl } from "@/shared/deployment/public-origin";
import { refusedAtEdge } from "./agent-tools-gateway.server";
import {
  exchangeFailureStatus,
  exchangeRequest,
  exchangeResponse,
  exchangeResponseHeaders,
} from "./edge-gateway-forward.server";
import { webMcpBackend } from "./workspace-backend-preview.server";
import {
  withWorkspaceRpcClient,
  workspaceRpcCaller,
} from "./workspace-rpc-client.server";

/** The WebMCP exchange the transport setting selects. */
export const forwardWebMcp = Effect.fnUntraced(
  function* (request: Request, local: (request: Request) => Promise<Response>) {
    const { transport, preview } = yield* webMcpBackend;
    if (transport === "local") {
      return yield* Effect.promise(async () => local(request));
    }
    // The origin, bearer and content-type checks and the Vercel Firewall's
    // per-IP limit run here, where the caller's own request is seen.
    const refused = refusedBrowserRequest(
      request,
      publicUrl(request.url).origin
    );
    if (Option.isSome(refused)) return refused.value;
    const limited = yield* refusedAtEdge(request);
    if (Option.isSome(limited)) return limited.value;
    const exchange = yield* exchangeRequest(request, "web-mcp");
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
 * Serves a WebMCP request in-process, or forwards it through the EdgeGateway
 * to the Workspace API, as `WORKSPACE_WEB_MCP_TRANSPORT` selects. Either way
 * a started tool call finishes after its client disconnects.
 */
export const routeWebMcp = (
  request: Request,
  local: (request: Request) => Promise<Response>
) =>
  runWorkspaceEffect("webMcp.transport", { boundary: "route" })(
    forwardWebMcp(request, local)
  );
