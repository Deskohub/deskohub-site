import "server-only";

import { isIP } from "node:net";
import { Effect, Option } from "effect";
import { authGatewayPolicy } from "@/features/account/backend/auth/auth-gateway-policy.server";
import { mirrorForwardedAuthConsent } from "@/features/account/backend/auth/mirror-forwarded-auth-consent.server";
import { logForwardedPreviewSignInEmail } from "@/features/account/backend/auth/send-magic-link-email";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { vercelClientAddressHeader } from "@/shared/deployment/trusted-client-address";
import {
  exchangeRequest,
  exchangeResponse,
  exchangeResponseHeaders,
} from "./edge-gateway-forward.server";
import { authBackend } from "./workspace-backend-preview.server";
import {
  withWorkspaceRpcClient,
  workspaceRpcCaller,
} from "./workspace-rpc-client.server";

const forward = Effect.fnUntraced(
  function* (request: Request, local: (request: Request) => Promise<Response>) {
    const url = new URL(request.url);
    // Deletion still runs with the frontend cleanup services until they move.
    if (
      url.pathname === "/api/auth/delete-user" ||
      url.pathname === "/api/auth/delete-user/callback"
    ) {
      return yield* Effect.promise(async () => local(request));
    }
    const { transport, preview, publicOrigin } = yield* authBackend;
    if (transport === "local") {
      return yield* Effect.promise(async () => local(request));
    }
    if (transport === "preview-rpc" && url.origin !== publicOrigin) {
      return new Response(null, { status: 403 });
    }
    const exchange = yield* exchangeRequest(
      request,
      "better-auth",
      authGatewayPolicy(url.pathname, request.headers)
    );
    const clientAddress = Option.fromNullishOr(
      request.headers.get(vercelClientAddressHeader)
    ).pipe(Option.filter((address) => isIP(address) !== 0));
    const caller = workspaceRpcCaller(request);
    const result = yield* withWorkspaceRpcClient(
      { ...caller, clientAddress },
      preview,
      (client) => client.forward(exchange)
    );
    if (
      transport === "preview-rpc" &&
      url.pathname === "/api/auth/sign-in/magic-link" &&
      request.method === "POST" &&
      result.status === 200 &&
      result.previewSignInEmail
    ) {
      logForwardedPreviewSignInEmail(result.previewSignInEmail);
    }
    const headers = exchangeResponseHeaders(result.headers);
    yield* mirrorForwardedAuthConsent(
      request,
      headers,
      caller.locale,
      publicOrigin
    );
    return exchangeResponse(request, result.status, headers, result.body);
  },
  Effect.catchTag("ExchangeBodyTooLarge", () =>
    Effect.succeed(new Response(null, { status: 413 }))
  ),
  Effect.orElseSucceed(() => new Response(null, { status: 503 }))
);

export const routeBetterAuth = (
  request: Request,
  local: (request: Request) => Promise<Response>
) =>
  runWorkspaceEffect("account.auth.transport", { boundary: "route" })(
    forward(request, local)
  );
