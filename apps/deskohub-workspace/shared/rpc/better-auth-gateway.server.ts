import "server-only";

import { isIP } from "node:net";
import { parseCookies } from "better-auth/cookies";
import { Effect, Option } from "effect";
import { authGatewayPolicy } from "@/features/account/backend/auth/auth-gateway-policy.server";
import { logForwardedPreviewSignInEmail } from "@/features/account/backend/auth/send-magic-link-email";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { vercelClientAddressHeader } from "@/shared/deployment/trusted-client-address";
import {
  exchangeRequest,
  exchangeResponse,
  exchangeResponseHeaders,
} from "./edge-gateway-forward.server";
import { settleForwardedAnonymisation } from "./forwarded-person-anonymisation.server";
import { authBackend } from "./workspace-backend-preview.server";
import {
  withWorkspaceRpcClient,
  workspaceRpcCaller,
} from "./workspace-rpc-client.server";

// Only prove absence. Leave even empty, legacy, secure, or chunked session
// cookies to Better Auth. Expo sends its stored cookies in the same header.
const sessionCookieName =
  /^(?:__Secure-)?better-auth[.-]session_(?:token|data)(?:\.\d+)?$/;
const hasSessionCredential = (headers: Headers) => {
  if (headers.has("authorization")) return true;
  const cookies = parseCookies(headers.get("cookie") ?? "");
  return Array.from(cookies.keys()).some((name) =>
    sessionCookieName.test(name)
  );
};

const forward = Effect.fnUntraced(
  function* (request: Request, local: (request: Request) => Promise<Response>) {
    const url = new URL(request.url);
    const { transport, preview, publicOrigin } = yield* authBackend;
    if (transport === "preview-rpc" && url.origin !== publicOrigin) {
      return new Response(null, { status: 403 });
    }
    if (
      request.method === "GET" &&
      url.pathname === "/api/auth/get-session" &&
      !hasSessionCredential(request.headers)
    ) {
      return new Response("null", {
        headers: { "content-type": "application/json" },
      });
    }
    if (transport === "local") {
      return yield* Effect.promise(async () => local(request));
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
    yield* settleForwardedAnonymisation(
      result.personAnonymisation,
      url.pathname === "/api/auth/delete-user" && result.status === 200
        ? "deleted-account"
        : undefined
    );
    return exchangeResponse(
      request,
      result.status,
      exchangeResponseHeaders(result.headers),
      result.body
    );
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
