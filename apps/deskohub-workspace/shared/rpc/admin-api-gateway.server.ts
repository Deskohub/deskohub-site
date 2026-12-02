import "server-only";

import {
  CliAuthenticationRateLimited,
  CliServiceUnavailable,
} from "@deskohub/workspace-admin-api";
import { Effect, Schema } from "effect";
import { HttpServerRequest } from "effect/http";
import {
  makeServiceUnavailable,
  mapAdministrationApiFailure,
} from "@/features/admin-cli/administration-api-failure";
import { CliAuthenticationAdmission } from "@/features/admin-cli/cli-authentication-admission.service";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import {
  exchangeFailureStatus,
  exchangeRequest,
  exchangeResponse,
  exchangeResponseHeaders,
} from "./edge-gateway-forward.server";
import { adminApiBackend } from "./workspace-backend-preview.server";
import {
  withWorkspaceRpcClient,
  workspaceRpcCaller,
} from "./workspace-rpc-client.server";

/**
 * Whether the Workspace API's router would send the request to the CLI
 * sign-in start, which decodes, ignores case, and collapses repeated or
 * trailing slashes, so no spelling of the path skips the edge rate limit.
 */
const startsCliAuthentication = (request: Request) => {
  if (request.method !== "POST") {
    return false;
  }
  const pathname = new URL(request.url).pathname;
  let decoded = pathname;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    // An undecodable path still gets compared in its raw form.
  }
  return (
    decoded.toLowerCase().replace(/\/+/g, "/").replace(/\/$/, "") ===
    "/api/v1/cli/auth"
  );
};

/**
 * The rejection the administration API answers for a CLI sign-in start the
 * Vercel Firewall refuses, or undefined when the start is admitted. The
 * Workspace API admits every start, so the rate limit runs here, at the edge.
 */
const cliAuthenticationRejection = (request: Request) =>
  Effect.flatMap(
    CliAuthenticationAdmission,
    (admission) => admission.isStartAllowed
  ).pipe(
    Effect.provideService(
      HttpServerRequest.HttpServerRequest,
      HttpServerRequest.fromWeb(request)
    ),
    Effect.provide(CliAuthenticationAdmission.Live),
    Effect.map((allowed) =>
      allowed
        ? undefined
        : Response.json(
            Schema.encodeSync(CliAuthenticationRateLimited)(
              new CliAuthenticationRateLimited({
                message:
                  "Too many CLI authentication requests were started. Try again shortly.",
              })
            ),
            { status: 429 }
          )
    ),
    mapAdministrationApiFailure(makeServiceUnavailable),
    Effect.catchTag("CliServiceUnavailable", (unavailable) =>
      Effect.succeed(
        Response.json(Schema.encodeSync(CliServiceUnavailable)(unavailable), {
          status: 503,
        })
      )
    )
  );

/** The administration API exchange the transport setting selects. */
export const forwardAdminApi = Effect.fnUntraced(
  function* (request: Request, local: (request: Request) => Promise<Response>) {
    const { transport, preview } = yield* adminApiBackend;
    if (transport === "local") {
      return yield* Effect.promise(async () => local(request));
    }
    if (startsCliAuthentication(request)) {
      const rejection = yield* cliAuthenticationRejection(request);
      if (rejection) {
        return rejection;
      }
    }
    const exchange = yield* exchangeRequest(request, "admin-api");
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
 * Serves an administration API request in-process, or forwards it through
 * the EdgeGateway to the Workspace API, as `WORKSPACE_ADMIN_API_TRANSPORT`
 * selects.
 */
export const routeAdminApi = (
  request: Request,
  local: (request: Request) => Promise<Response>
) =>
  runWorkspaceEffect("adminApi.transport", { boundary: "route" })(
    forwardAdminApi(request, local)
  );
