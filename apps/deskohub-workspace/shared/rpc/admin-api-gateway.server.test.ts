import "@/shared/testing/workspace-test-env";

import { afterEach, expect, mock, test } from "bun:test";
import type {
  GatewaySurfaceRejected,
  HttpExchangeRequest,
  HttpExchangeResponse,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect } from "effect";

const firewall = await import("@vercel/firewall");
const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");

let rateLimited = false;
let firewallError: "not-found" | undefined;
const rateLimitChecks: string[] = [];

mock.module("@vercel/firewall", () => ({
  ...firewall,
  checkRateLimit: async (id: string) => {
    rateLimitChecks.push(id);
    return firewallError
      ? { error: firewallError, rateLimited: false }
      : { rateLimited };
  },
}));

const forwarded: (typeof HttpExchangeRequest.Type)[] = [];
const reply: Effect.Effect<
  typeof HttpExchangeResponse.Type,
  GatewaySurfaceRejected
> = Effect.succeed({
  status: 200,
  headers: [["content-type", "application/json"]],
  body: new TextEncoder().encode('{"ok":true}'),
});

mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: <A, E>(
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    withClient: (client: {
      readonly forward: (
        exchange: typeof HttpExchangeRequest.Type
      ) => typeof reply;
    }) => Effect.Effect<A, E>
  ) =>
    withClient({
      forward: (exchange) =>
        Effect.suspend(() => {
          forwarded.push(exchange);
          return reply;
        }),
    }),
}));

const { forwardAdminApi } = await import("./admin-api-gateway.server");

let transport: string | undefined;

const routeAdminApi = (
  request: Request,
  local: (request: Request) => Promise<Response>
) =>
  Effect.runPromise(
    forwardAdminApi(request, local).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            VERCEL_ENV: "production",
            ...(transport && { WORKSPACE_ADMIN_API_TRANSPORT: transport }),
          })
        )
      )
    )
  );

afterEach(() => {
  forwarded.length = 0;
  rateLimitChecks.length = 0;
  rateLimited = false;
  firewallError = undefined;
  transport = undefined;
});

const startAuthentication = (path = "/api/v1/cli/auth") =>
  new Request(`https://workspace.example${path}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: '{"clientName":"dhw"}',
  });

test.each([undefined, "local"])(
  "serves the request in-process when the transport is %s",
  async (setting) => {
    transport = setting;
    const local = mock(
      async (_request: Request) => new Response("local", { status: 200 })
    );
    const response = await routeAdminApi(startAuthentication(), local);
    expect(local).toHaveBeenCalledTimes(1);
    expect(forwarded).toHaveLength(0);
    expect(rateLimitChecks).toHaveLength(0);
    expect(await response.text()).toBe("local");
  }
);

test("forwards an admitted CLI sign-in start through the gateway over rpc", async () => {
  transport = "rpc";
  const local = mock(async (_request: Request) => new Response(null));
  const response = await routeAdminApi(startAuthentication(), local);
  expect(local).not.toHaveBeenCalled();
  expect(rateLimitChecks).toEqual(["cli-authentication-start"]);
  const [exchange] = forwarded;
  expect(exchange?.surface).toBe("admin-api");
  expect(exchange?.method).toBe("POST");
  expect(exchange?.pathAndQuery).toBe("/api/v1/cli/auth");
  expect(new TextDecoder().decode(exchange?.body)).toBe('{"clientName":"dhw"}');
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ ok: true });
});

test("forwards other administration requests without the sign-in rate limit", async () => {
  transport = "rpc";
  rateLimited = true;
  const response = await routeAdminApi(
    new Request("https://workspace.example/api/v1/cli/info"),
    async () => new Response(null)
  );
  expect(response.status).toBe(200);
  expect(rateLimitChecks).toHaveLength(0);
  expect(forwarded.map((exchange) => exchange.pathAndQuery)).toEqual([
    "/api/v1/cli/info",
  ]);
});

test("rejects a rate-limited CLI sign-in start without calling the gateway", async () => {
  transport = "rpc";
  rateLimited = true;
  const local = mock(async (_request: Request) => new Response(null));
  const response = await routeAdminApi(startAuthentication(), local);
  expect(local).not.toHaveBeenCalled();
  expect(forwarded).toHaveLength(0);
  expect(response.status).toBe(429);
  expect(await response.json()).toMatchObject({
    _tag: "CliAuthenticationRateLimited",
  });
});

test.each(["/api/v1/cli/AUTH", "/api/v1/cli/%61uth", "/api/v1/cli//auth/"])(
  "rate-limits the sign-in start spelled %s",
  async (path) => {
    transport = "rpc";
    rateLimited = true;
    const response = await routeAdminApi(
      startAuthentication(path),
      async () => new Response(null)
    );
    expect(response.status).toBe(429);
    expect(forwarded).toHaveLength(0);
  }
);

test("answers 503 without forwarding when the rate limit cannot be checked", async () => {
  transport = "rpc";
  firewallError = "not-found";
  const response = await routeAdminApi(
    startAuthentication(),
    async () => new Response(null)
  );
  expect(response.status).toBe(503);
  expect(forwarded).toHaveLength(0);
  expect(await response.json()).toMatchObject({
    _tag: "CliServiceUnavailable",
  });
});
