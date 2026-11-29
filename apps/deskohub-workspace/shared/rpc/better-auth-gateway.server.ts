import "server-only";

import { isIP } from "node:net";
import { customerSignInLocaleHeader } from "@deskohub/workspace-customer-api/customer-locale";
import {
  allowlistCallerCookies,
  gatewayRequestBodyLimit,
  HttpExchangeRequest,
} from "@deskohub/workspace-rpc";
import { Data, Effect, Option, Schema } from "effect";
import { authGatewayPolicy } from "@/features/account/backend/auth/auth-gateway-policy.server";
import { mirrorForwardedAuthConsent } from "@/features/account/backend/auth/mirror-forwarded-auth-consent.server";
import { logForwardedPreviewSignInEmail } from "@/features/account/backend/auth/send-magic-link-email";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { vercelClientAddressHeader } from "@/shared/deployment/trusted-client-address";
import { authBackend } from "./workspace-backend-preview.server";
import {
  withWorkspaceRpcClient,
  workspaceRpcCaller,
} from "./workspace-rpc-client.server";

const requestHeaderNames = [
  "accept",
  "authorization",
  "content-type",
  customerSignInLocaleHeader,
  "dpop",
  "cookie",
  "expo-origin",
  "origin",
  "referer",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
] as const;

class AuthRequestBodyTooLarge extends Data.TaggedError(
  "AuthRequestBodyTooLarge"
) {}

class AuthRequestBodyInvalid extends Data.TaggedError(
  "AuthRequestBodyInvalid"
) {}

const readBody = async (request: Request) => {
  if (!request.body) return undefined;
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > gatewayRequestBodyLimit) {
        void reader.cancel().catch(() => undefined);
        throw new AuthRequestBodyTooLarge();
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
};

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
    const body = yield* Effect.tryPromise({
      try: () => readBody(request),
      catch: (cause) =>
        cause instanceof AuthRequestBodyTooLarge
          ? cause
          : new AuthRequestBodyInvalid(),
    });
    const trustedPolicy = yield* authGatewayPolicy(
      url.pathname,
      request.headers
    );
    const exchange = yield* Schema.decodeUnknownEffect(HttpExchangeRequest)({
      surface: "better-auth",
      method: request.method,
      pathAndQuery: url.pathname + url.search,
      headers: [
        ...trustedPolicy,
        ...requestHeaderNames.flatMap((name) => {
          const value =
            name === "cookie"
              ? allowlistCallerCookies(request.headers.get(name), "better-auth")
              : request.headers.get(name);
          return value == null ? [] : [[name, value]];
        }),
      ],
      body,
    });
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
    const headers = new Headers();
    for (const [name, value] of result.headers) headers.append(name, value);
    yield* mirrorForwardedAuthConsent(
      request,
      headers,
      caller.locale,
      publicOrigin
    );
    return new Response(
      request.method === "HEAD" || [204, 205, 304].includes(result.status)
        ? null
        : new Uint8Array(result.body),
      { status: result.status, headers }
    );
  },
  Effect.catchTag("AuthRequestBodyTooLarge", () =>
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
