import {
  allowlistCallerCookies,
  GatewaySurfaceRejected,
  type HttpExchangeMethod,
  type HttpExchangeRequest,
  type HttpExchangeResponse,
  type HttpExchangeSurface,
  httpExchangePolicies,
} from "@deskohub/workspace-rpc";
import { Effect, Option } from "effect";

/**
 * A path the surface serves, by exact pathname or pathname prefix, with the
 * methods it accepts. The surface policy's method allowlist applies on top.
 */
export type ExchangeRoute =
  | {
      readonly pathPrefix: string;
      readonly methods: ReadonlySet<HttpExchangeMethod>;
    }
  | {
      readonly pathname: string;
      readonly methods: ReadonlySet<HttpExchangeMethod>;
    };

export interface ExchangeForwarding {
  readonly surface: HttpExchangeSurface;
  readonly routes: readonly ExchangeRoute[];
  readonly publicOrigin: string;
  readonly clientAddress: Option.Option<string>;
  readonly userAgent: Option.Option<string>;
  /** Gateway-set headers the surface forwards besides its policy headers. */
  readonly gatewayHeaders?: ReadonlySet<string>;
  readonly handler: (request: Request) => Promise<Response>;
}

const routeAccepts = (
  route: ExchangeRoute,
  pathname: string,
  method: HttpExchangeMethod
) =>
  ("pathPrefix" in route
    ? pathname.startsWith(route.pathPrefix)
    : pathname === route.pathname) && route.methods.has(method);

const bodylessMethods = new Set<HttpExchangeMethod>(["GET", "HEAD"]);

/**
 * Replays an edge exchange against a backend web handler for one surface,
 * enforcing its path, method, header and body policy, and buffers the reply.
 */
export const forwardExchange = Effect.fn("EdgeGateway.forwardExchange")(
  function* (
    exchange: typeof HttpExchangeRequest.Type,
    {
      surface,
      routes,
      publicOrigin,
      clientAddress,
      userAgent,
      gatewayHeaders,
      handler,
    }: ExchangeForwarding
  ) {
    const policy = httpExchangePolicies[surface];
    if (
      exchange.surface !== surface ||
      !exchange.pathAndQuery.startsWith("/") ||
      exchange.pathAndQuery.startsWith("//") ||
      exchange.pathAndQuery.includes("\\") ||
      !URL.canParse(exchange.pathAndQuery, publicOrigin)
    ) {
      return yield* new GatewaySurfaceRejected();
    }

    const url = new URL(exchange.pathAndQuery, publicOrigin);
    if (
      url.origin !== publicOrigin ||
      url.hash !== "" ||
      !policy.methods.has(exchange.method) ||
      !routes.some((route) =>
        routeAccepts(route, url.pathname, exchange.method)
      )
    ) {
      return yield* new GatewaySurfaceRejected();
    }

    if (
      exchange.body !== undefined &&
      exchange.body.byteLength > policy.bodyLimit
    ) {
      const tooLarge: typeof HttpExchangeResponse.Type = {
        status: 413,
        headers: [],
        body: new Uint8Array(),
      };
      return tooLarge;
    }

    const result: typeof HttpExchangeResponse.Type = yield* Effect.promise(
      async (signal) => {
        const headers = new Headers();
        for (const [name, value] of exchange.headers) {
          const key = name.toLowerCase();
          if (key === "cookie") {
            const cookie =
              policy.cookieScope === "none"
                ? undefined
                : allowlistCallerCookies(value, policy.cookieScope);
            if (cookie !== undefined) headers.set("cookie", cookie);
          } else if (
            policy.requestHeaders.has(key) ||
            gatewayHeaders?.has(key) ||
            policy.requestHeaderPrefixes.some((prefix) =>
              key.startsWith(prefix)
            )
          ) {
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
            !bodylessMethods.has(exchange.method) && exchange.body !== undefined
              ? new Uint8Array(exchange.body)
              : undefined,
        });
        const response = await handler(request);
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
        };
      }
    );
    return result;
  }
);
