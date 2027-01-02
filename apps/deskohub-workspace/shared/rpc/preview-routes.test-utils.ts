import { expect, spyOn } from "bun:test";
import { AsyncLocalStorage } from "node:async_hooks";
import {
  baseLocale,
  type SupportedLocale,
} from "@deskohub/i18n/locale-registry";
import { backendRevisionHeader } from "@deskohub/workspace-cloud-run/preview-generation";
import { Effect, Predicate, Schema } from "effect";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { withWorkspaceRequestContext } from "@/shared/backend/workspace-request-context";
import { withPreviewFrontendSession } from "./preview-frontend-request.server";
import type { PreviewFrontendSession } from "./preview-frontend-session";

// The simulated Next.js host drains each response's callbacks while that
// installation is still open, even when requests share a process.
type AfterResponse = () => unknown;
const responseTasks = new AsyncLocalStorage<AfterResponse[]>();

export const afterPreviewResponse = (task: AfterResponse) => {
  const tasks = responseTasks.getStore();
  if (!tasks) throw new Error("Missing preview request for after()");
  tasks.push(task);
};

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

export type PreviewRequestCalls =
  | 0
  | 1
  | 2
  | 3
  | {
      readonly parallelBatches: readonly [number, ...number[]];
      readonly concurrentReads?: number;
    }
  | { readonly concurrentReads: number }
  | "two-on-one-client";

// Every new client probes the active installation. The dashboard reads
// both staff counts on one client. Each RPC still reaches the API.
export const expectApplicationCall = (
  stages: readonly string[],
  before: number,
  calls: PreviewRequestCalls = 1
) => {
  const identity =
    before === 2 && calls !== 0 ? ["subject", "exchange", "identity"] : [];
  if (Predicate.isObject(calls)) {
    const batches = "parallelBatches" in calls ? calls.parallelBatches : [];
    const prefix = [
      ...identity,
      ...batches.flatMap((count) => [
        ...Array.from({ length: count }, () => "probe"),
        ...Array.from({ length: count }, () => "rpc"),
      ]),
    ];
    const observed = stages.slice(before);
    expect(observed.slice(0, prefix.length)).toEqual(prefix);
    // Independent chains of API reads can finish in any order. Each RPC
    // must still consume its own probe before the request can complete.
    const reads = observed.slice(prefix.length);
    expect(reads).toHaveLength(2 * (calls.concurrentReads ?? 0));
    let outstanding = 0;
    for (const stage of reads) {
      if (stage === "probe") {
        outstanding += 1;
      } else {
        expect(stage).toBe("rpc");
        expect(outstanding).toBeGreaterThan(0);
        outstanding -= 1;
      }
    }
    expect(outstanding).toBe(0);
    return;
  }
  const expected =
    calls === "two-on-one-client"
      ? ["probe", "rpc", "rpc"]
      : Array.from({ length: calls }, () => ["probe", "rpc"]).flat();
  expect(stages.slice(before)).toEqual([...identity, ...expected]);
};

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
  const browserMcp = await import("@/app/api/mcp/web/route");
  const invoicePdf = await import(
    "@/app/[locale]/(site)/(full-header)/account/invoices/[invoiceId]/pdf/route"
  );
  const correctiveDocumentPdf = await import(
    "@/app/[locale]/(site)/(full-header)/account/invoices/[invoiceId]/corrective-document/route"
  );
  const adminCustomersExport = await import(
    "@/app/[locale]/admin/customers/export/route"
  );
  const adminReservationsExport = await import(
    "@/app/[locale]/admin/reservations/export/route"
  );
  const invoiceExport = await import(
    "@/app/[locale]/(site)/(full-header)/account/invoices/export/route"
  );
  const { callSessionTool } = await import(
    "@/features/agent-tools/webmcp/agent-tool-mcp-client"
  );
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
    const scoped = async <A>(
      request: Request,
      use: () => Promise<A>,
      expectedCalls: PreviewRequestCalls = 1
    ) => {
      expect(new URL(request.url).origin).toBe(origin);
      const before = stages.length;
      const tasks: AfterResponse[] = [];
      const response = await responseTasks.run(tasks, async () => {
        try {
          return await withPreviewFrontendSession(session, request, use);
        } finally {
          for (const task of tasks) await task();
        }
      });
      expectApplicationCall(stages, before, expectedCalls);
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
          method: "GET" | "POST",
          expectedCalls: PreviewRequestCalls = 1
        ) => {
          const request = new Request(origin, { method, headers: { cookie } });
          return scoped(
            request,
            () =>
              runWorkspaceEffect("test.preview.webRequest")(
                effect.pipe(withWorkspaceRequestContext(request.headers))
              ),
            expectedCalls
          );
        };
        const accountHeaders = (): HeadersInit => (cookie ? { cookie } : {});
        return {
          request: run,
          invoicePdf: (locale: SupportedLocale, invoiceId: string) => {
            const request = new Request(
              new URL(`/${locale}/account/invoices/${invoiceId}/pdf`, origin),
              { headers: accountHeaders() }
            );
            return scoped(request, () =>
              invoicePdf.GET(request, {
                params: Promise.resolve({ locale, invoiceId }),
              })
            );
          },
          correctiveDocumentPdf: (
            locale: SupportedLocale,
            invoiceId: string
          ) => {
            const request = new Request(
              new URL(
                `/${locale}/account/invoices/${invoiceId}/corrective-document`,
                origin
              ),
              { headers: accountHeaders() }
            );
            return scoped(request, () =>
              correctiveDocumentPdf.GET(request, {
                params: Promise.resolve({ locale, invoiceId }),
              })
            );
          },
          administrationExport: (
            list: "customers" | "reservations",
            locale: SupportedLocale,
            date: string
          ) => {
            const url = new URL(`/${locale}/admin/${list}/export`, origin);
            url.searchParams.set("from", date);
            url.searchParams.set("to", date);
            const request = new Request(url, { headers: accountHeaders() });
            const route =
              list === "customers"
                ? adminCustomersExport
                : adminReservationsExport;
            return scoped(request, () =>
              route.GET(request, { params: Promise.resolve({ locale }) })
            );
          },
          invoiceExport: (locale: SupportedLocale) => {
            const request = new Request(
              new URL(`/${locale}/account/invoices/export`, origin),
              { headers: accountHeaders() }
            );
            return scoped(request, () =>
              invoiceExport.GET(request, {
                params: Promise.resolve({ locale }),
              })
            );
          },
          listPasses: async (locale: SupportedLocale) => {
            const send = (
              input: Parameters<typeof fetch>[0],
              init?: RequestInit
            ) => {
              if (input !== "/api/mcp/web")
                throw new Error("Unexpected browser tool request");
              const request = new Request(new URL(input, origin), init);
              request.headers.set("origin", origin);
              request.headers.set("cookie", cookie);
              return bind(browserMcp.POST)(request);
            };
            const transport = spyOn(globalThis, "fetch").mockImplementationOnce(
              Object.assign(send, { preconnect: globalThis.fetch.preconnect })
            );
            try {
              const response = await Effect.runPromise(
                callSessionTool("list_passes", { locale })
              );
              if (response.isError)
                throw new Error("Expected browser list_passes to succeed");
              return response.structuredContent;
            } finally {
              transport.mockRestore();
            }
          },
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
        "better-auth": (request: Request) => {
          expect(request.method).toBe("GET");
          expect(new URL(request.url).pathname).toBe("/api/auth/get-session");
          // Only a request without credentials can skip the backend session check.
          const guest =
            !request.headers.has("cookie") &&
            !request.headers.has("authorization");
          return scoped(request, () => auth.GET(request), guest ? 0 : 1);
        },
        "customer-api": bind((request) => {
          if (request.method === "POST") return customer.POST(request);
          if (request.method === "PUT") return customer.PUT(request);
          if (request.method === "DELETE") return customer.DELETE(request);
          return customer.GET(request);
        }),
      },
      auth: bind((request) =>
        request.method === "POST" ? auth.POST(request) : auth.GET(request)
      ),
      mcp: bind(mcp.POST),
      cli: bind((request) =>
        request.method === "POST" ? cli.POST(request) : cli.GET(request)
      ),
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
