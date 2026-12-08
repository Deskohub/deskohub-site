import {
  authGatewayPasskeyGateHeader,
  authGatewayScreeningHeader,
  authGatewaySignInCodeGateHeader,
  type HttpExchangeMethod,
  type HttpExchangeRequest,
  type HttpExchangeResponse,
} from "@deskohub/workspace-rpc";
import { Effect, type Option } from "effect";
import {
  type ExchangeRoute,
  forwardExchange,
} from "../../../shared/edge-gateway/forward-exchange";
import { captureAccountDeletion } from "./forwarded-account-deletion";
import { capturePreviewAuthDelivery } from "./preview-auth-delivery";

const discoveryMethods = new Set<HttpExchangeMethod>(["GET", "HEAD"]);

const routes: readonly ExchangeRoute[] = [
  { pathPrefix: "/api/auth/", methods: new Set(["GET", "POST"]) },
  ...[
    "/.well-known/oauth-authorization-server/api/auth",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/api/mcp",
  ].map((pathname) => ({ pathname, methods: discoveryMethods })),
];

const gatewayHeaders = new Set([
  authGatewayPasskeyGateHeader,
  authGatewayScreeningHeader,
  authGatewaySignInCodeGateHeader,
]);

type PreviewSignInEmail = Awaited<
  ReturnType<typeof capturePreviewAuthDelivery>
>["email"];

interface BetterAuthForwarding {
  readonly publicOrigin: string;
  readonly clientAddress: Option.Option<string>;
  readonly userAgent: Option.Option<string>;
  readonly handler: (request: Request) => Promise<Response>;
}

export const forwardBetterAuth = Effect.fn("EdgeGateway.forwardBetterAuth")(
  function* (
    exchange: typeof HttpExchangeRequest.Type,
    { handler, ...forwarding }: BetterAuthForwarding
  ) {
    let previewSignInEmail: PreviewSignInEmail | undefined;
    let deletedAccountId: string | undefined;
    const response: typeof HttpExchangeResponse.Type = yield* forwardExchange(
      exchange,
      {
        ...forwarding,
        surface: "better-auth",
        routes,
        gatewayHeaders,
        handler: async (request) => {
          const { result, accountId } = await captureAccountDeletion(
            async () => {
              const { result, email } = await capturePreviewAuthDelivery(() =>
                handler(request)
              );
              previewSignInEmail = email;
              return result;
            }
          );
          // Reported once the deletion hook tombstoned the account, as the
          // local deletion schedules the anonymisation, whatever Better Auth
          // answers afterwards.
          deletedAccountId = accountId;
          return result;
        },
      }
    );
    return {
      ...response,
      ...(previewSignInEmail && { previewSignInEmail }),
      ...(deletedAccountId && {
        personAnonymisation: {
          reason: "deleted-account" as const,
          accountId: deletedAccountId,
        },
      }),
    };
  }
);
