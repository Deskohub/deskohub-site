import { customerSignInLocaleHeader } from "@deskohub/workspace-customer-api/customer-locale";
import {
  allowlistCallerCookies,
  authGatewayPasskeyGateHeader,
  authGatewayScreeningHeader,
  authGatewaySignInCodeGateHeader,
  GatewaySurfaceRejected,
  gatewayRequestBodyLimit,
  type HttpExchangeRequest,
  type HttpExchangeResponse,
} from "@deskohub/workspace-rpc";
import { Effect, Option } from "effect";
import { capturePreviewAuthDelivery } from "./preview-auth-delivery";

const discoveryPaths = new Set([
  "/.well-known/oauth-authorization-server/api/auth",
  "/.well-known/oauth-protected-resource",
  "/.well-known/oauth-protected-resource/api/mcp",
]);

const allowedHeaders = new Set([
  authGatewayPasskeyGateHeader,
  authGatewayScreeningHeader,
  authGatewaySignInCodeGateHeader,
  "accept",
  "authorization",
  "content-type",
  customerSignInLocaleHeader,
  "dpop",
  "expo-origin",
  "origin",
  "referer",
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
]);

interface BetterAuthForwarding {
  readonly publicOrigin: string;
  readonly clientAddress: Option.Option<string>;
  readonly userAgent: Option.Option<string>;
  readonly handler: (request: Request) => Promise<Response>;
}

export const forwardBetterAuth = Effect.fn("EdgeGateway.forwardBetterAuth")(
  function* (
    exchange: typeof HttpExchangeRequest.Type,
    { publicOrigin, clientAddress, userAgent, handler }: BetterAuthForwarding
  ) {
    if (
      exchange.surface !== "better-auth" ||
      !exchange.pathAndQuery.startsWith("/") ||
      exchange.pathAndQuery.startsWith("//") ||
      exchange.pathAndQuery.includes("\\") ||
      !URL.canParse(exchange.pathAndQuery, publicOrigin)
    ) {
      return yield* new GatewaySurfaceRejected();
    }

    const url = new URL(exchange.pathAndQuery, publicOrigin);
    const discovery = discoveryPaths.has(url.pathname);
    if (
      url.origin !== publicOrigin ||
      url.hash !== "" ||
      (discovery
        ? exchange.method !== "GET" && exchange.method !== "HEAD"
        : !url.pathname.startsWith("/api/auth/") ||
          (exchange.method !== "GET" && exchange.method !== "POST"))
    ) {
      return yield* new GatewaySurfaceRejected();
    }

    if (
      exchange.body !== undefined &&
      exchange.body.byteLength > gatewayRequestBodyLimit
    ) {
      return { status: 413, headers: [], body: new Uint8Array() };
    }

    const result: typeof HttpExchangeResponse.Type = yield* Effect.promise(
      async (signal) => {
        const headers = new Headers();
        for (const [name, value] of exchange.headers) {
          const key = name.toLowerCase();
          if (key === "cookie") {
            const cookie = allowlistCallerCookies(value, "better-auth");
            if (cookie !== undefined) headers.set("cookie", cookie);
          } else if (allowedHeaders.has(key)) {
            headers.append(key, value);
          }
        }
        if (Option.isSome(clientAddress)) {
          headers.set("x-vercel-forwarded-for", clientAddress.value);
        }
        if (Option.isSome(userAgent))
          headers.set("user-agent", userAgent.value);
        const request = new Request(url, {
          method: exchange.method,
          headers,
          signal,
          body:
            exchange.method === "POST" && exchange.body !== undefined
              ? new Uint8Array(exchange.body)
              : undefined,
        });
        const { result: response, email } = await capturePreviewAuthDelivery(
          () => handler(request)
        );
        const responseHeaders: [string, string][] = [];
        response.headers.forEach((value, name) => {
          if (name !== "set-cookie") responseHeaders.push([name, value]);
        });
        for (const value of response.headers.getSetCookie()) {
          responseHeaders.push(["set-cookie", value]);
        }
        return {
          status: response.status,
          headers: responseHeaders,
          body: new Uint8Array(await response.arrayBuffer()),
          ...(email && { previewSignInEmail: email }),
        };
      }
    );
    return result;
  }
);
