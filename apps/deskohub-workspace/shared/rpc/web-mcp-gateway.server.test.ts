import "@/shared/testing/workspace-test-env";

import { afterEach, expect, mock, test } from "bun:test";
import type {
  GatewaySurfaceRejected,
  HttpExchangeRequest,
  HttpExchangeResponse,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect } from "effect";

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");

const forwarded: (typeof HttpExchangeRequest.Type)[] = [];
let reply: Effect.Effect<
  typeof HttpExchangeResponse.Type,
  GatewaySurfaceRejected
> = Effect.succeed({
  status: 200,
  headers: [["content-type", "application/json"]],
  body: new TextEncoder().encode('{"jsonrpc":"2.0","id":1,"result":{}}'),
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

let rateLimit: { rateLimited: boolean; error?: "not-found" | "blocked" } = {
  rateLimited: false,
};
const checkRateLimit = mock(async () => rateLimit);
const firewall = await import("@vercel/firewall");
mock.module("@vercel/firewall", () => ({ ...firewall, checkRateLimit }));

const { forwardWebMcp, routeWebMcp: runWebMcpRoute } = await import(
  "./web-mcp-gateway.server"
);

let transport: string | undefined;

const routeWebMcp = (
  request: Request,
  local: (request: Request) => Promise<Response>
) =>
  Effect.runPromise(
    forwardWebMcp(request, local).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            VERCEL_ENV: "production",
            ...(transport && { WORKSPACE_WEB_MCP_TRANSPORT: transport }),
          })
        )
      )
    )
  );

afterEach(() => {
  forwarded.length = 0;
  transport = undefined;
  rateLimit = { rateLimited: false };
  checkRateLimit.mockClear();
});

const siteOrigin = "https://workspace.example";

const webMcpRequest = (method: string, headers: Record<string, string> = {}) =>
  new Request(`${siteOrigin}/api/mcp/web`, {
    method: "POST",
    headers: {
      origin: siteOrigin,
      "content-type": "application/json",
      cookie: "better-auth.session_token=synthetic; other=dropped",
      ...headers,
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 7,
      method,
      ...(method === "tools/call" && {
        params: { name: "get_quote", arguments: {} },
      }),
    }),
  });

const noLocal = mock(async (_request: Request) => new Response(null));

test.each([undefined, "local"])(
  "serves the request in-process when the transport is %s",
  async (setting) => {
    transport = setting;
    const local = mock(
      async (_request: Request) => new Response("local", { status: 200 })
    );
    const response = await routeWebMcp(webMcpRequest("tools/call"), local);
    expect(local).toHaveBeenCalledTimes(1);
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(forwarded).toHaveLength(0);
    expect(await response.text()).toBe("local");
  }
);

test("forwards a same-origin request with only the session cookie", async () => {
  transport = "rpc";
  const response = await routeWebMcp(webMcpRequest("tools/list"), noLocal);
  expect(checkRateLimit).not.toHaveBeenCalled();
  expect(
    forwarded.map(({ surface, method, pathAndQuery, headers }) => ({
      surface,
      method,
      pathAndQuery,
      cookie: headers.find(([name]) => name === "cookie")?.[1],
    }))
  ).toEqual([
    {
      surface: "web-mcp",
      method: "POST",
      pathAndQuery: "/api/mcp/web",
      cookie: "better-auth.session_token=synthetic",
    },
  ]);
  expect(response.status).toBe(200);
});

test("checks the tool-call limit before forwarding a tool call", async () => {
  transport = "rpc";
  await routeWebMcp(webMcpRequest("tools/call"), noLocal);
  expect(checkRateLimit).toHaveBeenCalledTimes(1);
  expect(forwarded).toHaveLength(1);
});

test("answers a rate-limited tool call at the edge", async () => {
  transport = "rpc";
  rateLimit = { rateLimited: true };
  const response = await routeWebMcp(webMcpRequest("tools/call"), noLocal);
  expect(forwarded).toHaveLength(0);
  expect(await response.json()).toMatchObject({
    id: 7,
    result: { isError: true },
  });
});

test.each([
  {
    name: "another origin",
    headers: { origin: "https://attacker.example" },
    status: 403,
  },
  {
    name: "a bearer token",
    headers: { authorization: "Bearer synthetic" },
    status: 403,
  },
  {
    name: "a non-JSON body",
    headers: { "content-type": "text/plain" },
    status: 415,
  },
])(
  "refuses $name at the edge without forwarding",
  async ({ headers, status }) => {
    transport = "rpc";
    const response = await routeWebMcp(
      webMcpRequest("tools/call", headers),
      noLocal
    );
    expect(response.status).toBe(status);
    expect(forwarded).toHaveLength(0);
    expect(checkRateLimit).not.toHaveBeenCalled();
  }
);

test("finishes a forwarded call after its client disconnects", async () => {
  const received = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const answered = reply;
  const previousTransport = process.env.WORKSPACE_WEB_MCP_TRANSPORT;
  process.env.WORKSPACE_WEB_MCP_TRANSPORT = "rpc";
  reply = Effect.sync(received.resolve).pipe(
    Effect.andThen(Effect.promise(() => release.promise)),
    Effect.andThen(answered)
  );
  try {
    const client = new AbortController();
    const response = runWebMcpRoute(
      new Request(webMcpRequest("tools/list"), { signal: client.signal }),
      noLocal
    );
    await received.promise;
    client.abort();
    release.resolve();

    expect((await response).status).toBe(200);
    expect(forwarded).toHaveLength(1);
  } finally {
    reply = answered;
    if (previousTransport === undefined) {
      delete process.env.WORKSPACE_WEB_MCP_TRANSPORT;
    } else process.env.WORKSPACE_WEB_MCP_TRANSPORT = previousTransport;
  }
});
