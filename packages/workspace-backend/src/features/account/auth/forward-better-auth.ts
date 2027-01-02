import {
  authGatewayScreeningHeader,
  type HttpExchangeMethod,
  type HttpExchangeRequest,
  type HttpExchangeResponse,
} from "@deskohub/workspace-rpc";
import { Effect, type Option } from "effect";
import type { ExchangeRoute } from "../../../shared/edge-gateway/forward-exchange";
import { forwardAnonymisingExchange } from "../backend/forward-anonymising-exchange";
import { capturePreviewAuthDelivery } from "./preview-auth-delivery";

const discoveryMethods = new Set<HttpExchangeMethod>(["GET", "HEAD"]);

const routes: readonly ExchangeRoute[] = [
  {
    pathPrefix: "/api/auth/",
    methods: new Set<HttpExchangeMethod>(["GET", "POST"]),
  },
  ...[
    "/.well-known/oauth-authorization-server/api/auth",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/api/mcp",
  ].map((pathname) => ({ pathname, methods: discoveryMethods })),
];

const gatewayHeaders = new Set([authGatewayScreeningHeader]);

type PreviewSignInEmail = Awaited<
  ReturnType<typeof capturePreviewAuthDelivery>
>["email"];

interface BetterAuthForwarding<R> {
  readonly publicOrigin: string;
  readonly clientAddress: Option.Option<string>;
  readonly userAgent: Option.Option<string>;
  readonly handler: (request: Request) => Promise<Response>;
  /** The release decisions this process adds for `pathname`. */
  readonly releaseHeaders: (
    pathname: string
  ) => Effect.Effect<readonly (readonly [string, string])[], never, R>;
}

export const forwardBetterAuth = Effect.fn("EdgeGateway.forwardBetterAuth")(
  function* <R>(
    exchange: typeof HttpExchangeRequest.Type,
    { handler, releaseHeaders, ...forwarding }: BetterAuthForwarding<R>
  ) {
    const releases = yield* releaseHeaders(
      URL.parse(exchange.pathAndQuery, forwarding.publicOrigin)?.pathname ?? ""
    );
    let previewSignInEmail: PreviewSignInEmail | undefined;
    const response: typeof HttpExchangeResponse.Type =
      yield* forwardAnonymisingExchange(exchange, {
        ...forwarding,
        surface: "better-auth",
        routes,
        gatewayHeaders,
        handler: async (request) => {
          for (const [name, value] of releases)
            request.headers.set(name, value);
          const { result, email } = await capturePreviewAuthDelivery(() =>
            handler(request)
          );
          previewSignInEmail = email;
          return result;
        },
      });
    return { ...response, ...(previewSignInEmail && { previewSignInEmail }) };
  }
);
