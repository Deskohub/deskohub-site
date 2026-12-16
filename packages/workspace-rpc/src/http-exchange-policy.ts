import { customerAnalyticsConsentHeader } from "@deskohub/workspace-customer-api/consent-banner";
import { customerSignInLocaleHeader } from "@deskohub/workspace-customer-api/customer-locale";
import { mobileAppVersionHeader } from "@deskohub/workspace-customer-api/mobile-version";
import { allowlistCallerCookies } from "./caller-cookies";
import {
  gatewayRequestBodyLimit,
  type HttpExchangeRequest,
} from "./edge-gateway";

export type HttpExchangeSurface = typeof HttpExchangeRequest.Type.surface;
export type HttpExchangeMethod = typeof HttpExchangeRequest.Type.method;

export interface HttpExchangeSurfacePolicy {
  readonly methods: ReadonlySet<HttpExchangeMethod>;
  /** Cookie allowlist applied to the caller's `cookie` header; none drops it. */
  readonly cookieScope: "better-auth" | "customer" | "none";
  /** Caller request headers the gateway forwards, besides `cookie`. */
  readonly requestHeaders: ReadonlySet<string>;
  readonly requestHeaderPrefixes: readonly string[];
  readonly bodyLimit: number;
  /**
   * What a client disconnect does to the backend call. `interrupt` cancels
   * every method; `continue-mutations` cancels only GET, HEAD and OPTIONS so
   * a started mutation runs to completion.
   */
  readonly disconnect: "interrupt" | "continue-mutations";
}

const kibibyte = 1024;
const mebibyte = 1024 * kibibyte;
const fetchMetadataHeaders = [
  "sec-fetch-dest",
  "sec-fetch-mode",
  "sec-fetch-site",
] as const;

const customerHeaders = new Set([
  "accept",
  "content-type",
  "origin",
  "user-agent",
  "x-deskohub-client",
  mobileAppVersionHeader,
  "x-deskohub-referral-code",
  "x-deskohub-workspace-replacement",
  ...fetchMetadataHeaders,
]);

export const httpExchangePolicies: Readonly<
  Record<HttpExchangeSurface, HttpExchangeSurfacePolicy>
> = {
  "better-auth": {
    methods: new Set<HttpExchangeMethod>(["GET", "HEAD", "POST"]),
    cookieScope: "better-auth",
    requestHeaders: new Set([
      "accept",
      "authorization",
      "content-type",
      customerSignInLocaleHeader,
      "dpop",
      "expo-origin",
      "origin",
      "referer",
      ...fetchMetadataHeaders,
    ]),
    requestHeaderPrefixes: [],
    bodyLimit: gatewayRequestBodyLimit,
    disconnect: "continue-mutations",
  },
  "customer-api": {
    methods: new Set<HttpExchangeMethod>([
      "GET",
      "HEAD",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
    ]),
    cookieScope: "customer",
    requestHeaders: new Set([
      ...customerHeaders,
      customerAnalyticsConsentHeader,
    ]),
    requestHeaderPrefixes: [],
    // Two MiB of upload plus multipart framing.
    bodyLimit: 2 * mebibyte + 64 * kibibyte,
    disconnect: "continue-mutations",
  },
  "admin-api": {
    methods: new Set<HttpExchangeMethod>([
      "GET",
      "HEAD",
      "POST",
      "PUT",
      "PATCH",
      "DELETE",
      "OPTIONS",
    ]),
    cookieScope: "none",
    requestHeaders: new Set([
      "accept",
      "authorization",
      "content-type",
      "user-agent",
      "x-dhw-team-table",
      "x-dhw-version",
    ]),
    requestHeaderPrefixes: [],
    bodyLimit: 2 * mebibyte + 64 * kibibyte,
    disconnect: "continue-mutations",
  },
  "agent-tools": {
    methods: new Set<HttpExchangeMethod>(["GET", "POST", "DELETE"]),
    cookieScope: "none",
    requestHeaders: new Set([
      "accept",
      "authorization",
      "content-type",
      "mcp-method",
      "mcp-name",
      "mcp-protocol-version",
      "mcp-session-id",
      "origin",
      // Classifies the caller's agent traffic, as on the Vercel route.
      "signature-agent",
      "user-agent",
    ]),
    requestHeaderPrefixes: ["mcp-param-"],
    bodyLimit: 4 * mebibyte,
    disconnect: "interrupt",
  },
  // The browser's web MCP calls carry only the customer session cookie.
  "web-mcp": {
    methods: new Set<HttpExchangeMethod>(["POST"]),
    cookieScope: "customer",
    requestHeaders: customerHeaders,
    requestHeaderPrefixes: [],
    bodyLimit: gatewayRequestBodyLimit,
    disconnect: "continue-mutations",
  },
};

const safeMethods = new Set<HttpExchangeMethod>(["GET", "HEAD", "OPTIONS"]);

export const interruptsOnDisconnect = (
  surface: HttpExchangeSurface,
  method: HttpExchangeMethod
) =>
  httpExchangePolicies[surface].disconnect === "interrupt" ||
  safeMethods.has(method);

/** Caller headers the surface forwards, with its cookie scope applied. */
export const forwardedExchangeRequestHeaders = (
  surface: HttpExchangeSurface,
  headers: Iterable<readonly [string, string]>
): [string, string][] => {
  const policy = httpExchangePolicies[surface];
  const forwarded: [string, string][] = [];
  for (const [rawName, value] of headers) {
    const name = rawName.toLowerCase();
    if (name === "cookie") {
      const cookie =
        policy.cookieScope === "none"
          ? undefined
          : allowlistCallerCookies(value, policy.cookieScope);
      if (cookie !== undefined) forwarded.push([name, cookie]);
    } else if (
      policy.requestHeaders.has(name) ||
      policy.requestHeaderPrefixes.some((prefix) => name.startsWith(prefix))
    ) {
      forwarded.push([name, value]);
    }
  }
  return forwarded;
};

const unforwardedResponseHeaders = new Set([
  "connection",
  "content-length",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "proxy-connection",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
]);

/**
 * Response headers to send back to the caller. Hop-by-hop headers and
 * `content-length` are dropped, and each `set-cookie` stays its own entry.
 */
export const forwardedExchangeResponseHeaders = (
  headers: Headers
): [string, string][] => {
  const forwarded: [string, string][] = [];
  headers.forEach((value, name) => {
    if (name !== "set-cookie" && !unforwardedResponseHeaders.has(name)) {
      forwarded.push([name, value]);
    }
  });
  for (const value of headers.getSetCookie()) {
    forwarded.push(["set-cookie", value]);
  }
  return forwarded;
};
