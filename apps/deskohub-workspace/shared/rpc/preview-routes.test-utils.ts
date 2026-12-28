import { expect } from "bun:test";
import {
  baseLocale,
  type SupportedLocale,
} from "@deskohub/i18n/locale-registry";
import { backendRevisionHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import { type Effect, Schema } from "effect";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { withWorkspaceRequestContext } from "@/shared/backend/workspace-request-context";
import { withPreviewFrontendSession } from "./preview-frontend-request.server";
import type { PreviewFrontendSession } from "./preview-frontend-session";

type Route = (request: Request) => Promise<Response>;

const decodeProtectedResourceDiscovery = Schema.decodeUnknownSync(
  Schema.Struct({
    resource: Schema.String,
    authorization_servers: Schema.Array(Schema.String),
  })
);

const decodeAuthorizationServerDiscovery = Schema.decodeUnknownSync(
  Schema.Struct({
    issuer: Schema.String,
    authorization_endpoint: Schema.String,
    token_endpoint: Schema.String,
  })
);

export const expectApplicationCall = (
  stages: readonly string[],
  before: number
) =>
  expect(stages.slice(before)).toEqual(
    before === 2
      ? ["subject", "exchange", "identity", "probe", "rpc"]
      : ["probe", "rpc"]
  );

// Load the ordinary Next.js route exports only after the test installs the
// loopback database mapping and its synthetic provider adapters.
export const loadPreviewRoutes = async () => {
  const paid = await import(
    "@/app/[locale]/(site)/(minimal-header)/checkout/pay/return/[orderId]/route"
  );
  const hosted = await import("@/app/api/checkout/mock-payment/route");
  const notify = await import("@/app/api/preview-payments/mock-payment/route");
  const auth = await import("@/app/api/auth/[...all]/route");
  const customer = await import("@/app/api/customer/[...path]/route");
  const cli = await import("@/app/api/v1/cli/[...path]/route");
  const resource = await import(
    "@/app/.well-known/oauth-protected-resource/api/mcp/route"
  );
  const authorization = await import(
    "@/app/.well-known/oauth-authorization-server/api/auth/route"
  );
  const mcp = await import("@/app/api/mcp/route");
  const { saveLocalePreferenceWithTransport } = await import(
    "@/features/account/backend/account-transport.server"
  );
  const { savedLocalePreference } = await import(
    "@/features/account/server/saved-locale-preference.server"
  );
  const unsubscribe = await import(
    "@/app/api/email-campaigns/unsubscribe/route"
  );

  return (
    session: PreviewFrontendSession,
    origin: string,
    stages: readonly string[]
  ) => {
    const scoped = async <A>(request: Request, use: () => Promise<A>) => {
      expect(new URL(request.url).origin).toBe(origin);
      const before = stages.length;
      const response = await withPreviewFrontendSession(session, request, use);
      expectApplicationCall(stages, before);
      return response;
    };
    const bind = (handler: Route) => (request: Request) =>
      scoped(request, () => handler(request));
    const get = async (handler: Route, path: string, status = 200) => {
      const result = await bind(handler)(
        new Request(new URL(path, origin), {
          headers: { accept: "application/json" },
        })
      );
      expect(result.status).toBe(status);
      return result;
    };
    return {
      web: (cookie: string) => {
        const run = <A, E>(
          effect: Effect.Effect<A, E>,
          method: "GET" | "POST"
        ) => {
          const request = new Request(origin, { method, headers: { cookie } });
          return scoped(request, () =>
            runWorkspaceEffect("test.preview.webPreference")(
              effect.pipe(withWorkspaceRequestContext(request.headers))
            )
          );
        };
        return {
          read: () => run(savedLocalePreference, "GET"),
          save: (locale: SupportedLocale) =>
            run(saveLocalePreferenceWithTransport(locale, baseLocale), "POST"),
        };
      },
      mockCheckout: bind((request) =>
        request.method === "POST" ? hosted.POST(request) : hosted.GET(request)
      ),
      mockWebhook: bind(notify.POST),
      paymentReturn: (
        url: string,
        locale: SupportedLocale,
        orderId: string
      ) => {
        const request = new Request(url);
        return scoped(request, () =>
          paid.GET(request, {
            params: Promise.resolve({ locale, orderId }),
          })
        );
      },
      app: {
        "better-auth": bind(auth.GET),
        "customer-api": bind((request) => {
          if (request.method === "POST") return customer.POST(request);
          if (request.method === "PUT") return customer.PUT(request);
          return customer.GET(request);
        }),
      },
      auth: bind((request) =>
        request.method === "POST" ? auth.POST(request) : auth.GET(request)
      ),
      mcp: bind(mcp.POST),
      discovery: async () => {
        const issuer = `${origin}/api/auth`;
        const details = await get(
          resource.GET,
          "/.well-known/oauth-protected-resource/api/mcp"
        );
        const protectedResource = decodeProtectedResourceDiscovery(
          await details.json()
        );
        expect(protectedResource).toMatchObject({
          resource: `${origin}/api/mcp`,
          authorization_servers: [issuer],
        });
        const server = await get(
          authorization.GET,
          "/.well-known/oauth-authorization-server/api/auth"
        );
        const authorizationServer = decodeAuthorizationServerDiscovery(
          await server.json()
        );
        expect(authorizationServer).toMatchObject({
          issuer,
          authorization_endpoint: `${issuer}/oauth2/authorize`,
          token_endpoint: `${issuer}/oauth2/token`,
        });
        const info = await get(cli.GET, "/api/v1/cli/info");
        expect(await info.json()).toMatchObject({
          service: "deskohub-workspace",
          apiVersion: "v1",
        });
        await get(cli.GET, "/api/v1/cli/session", 401);
        return {
          resource: protectedResource.resource,
          issuer: authorizationServer.issuer,
          authorizationEndpoint: authorizationServer.authorization_endpoint,
          tokenEndpoint: authorizationServer.token_endpoint,
        };
      },
      unsubscribe: async (
        value: string,
        commitSha: string,
        accepted: boolean
      ) => {
        const url = new URL("/api/email-campaigns/unsubscribe", origin);
        url.searchParams.set("token", value);
        const result = await bind(unsubscribe.POST)(
          new Request(url, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: "List-Unsubscribe=One-Click",
          })
        );
        expect(result.status).toBe(accepted ? 200 : 400);
        if (accepted) {
          expect(result.headers.get(backendRevisionHeader)).toBe(commitSha);
          expect(await result.json()).toEqual({ status: "unsubscribed" });
        }
      },
    };
  };
};
export type PreviewRoutes = ReturnType<
  Awaited<ReturnType<typeof loadPreviewRoutes>>
>;
export type PreviewAppRoutes = PreviewRoutes["app"];
