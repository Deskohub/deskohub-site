import "server-only";

import { Effect } from "effect";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import {
  exchangeFailureStatus,
  exchangeRequest,
  exchangeResponse,
  exchangeResponseHeaders,
} from "./edge-gateway-forward.server";
import { customerApiBackend } from "./workspace-backend-preview.server";
import {
  withWorkspaceRpcClient,
  workspaceRpcCaller,
} from "./workspace-rpc-client.server";

/** The customer API exchange the transport setting selects. */
export const forwardCustomerApi = Effect.fnUntraced(
  function* (request: Request, local: (request: Request) => Promise<Response>) {
    const { transport, preview } = yield* customerApiBackend;
    if (transport === "local") {
      return yield* Effect.promise(async () => local(request));
    }
    const exchange = yield* exchangeRequest(request, "customer-api");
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
 * Serves a customer API request in-process, or forwards it through the
 * EdgeGateway to the Workspace API, as `WORKSPACE_CUSTOMER_API_TRANSPORT`
 * selects.
 */
export const routeCustomerApi = (
  request: Request,
  local: (request: Request) => Promise<Response>
) =>
  runWorkspaceEffect("customerApi.transport", { boundary: "route" })(
    forwardCustomerApi(request, local)
  );
