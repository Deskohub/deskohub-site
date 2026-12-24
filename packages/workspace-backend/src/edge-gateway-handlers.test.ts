import { expect, test } from "bun:test";
import {
  EdgeGatewayRpcs,
  type HttpExchangeRequest,
  httpExchangePolicies,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Cause, Context, Effect, Exit, Layer, Option, Stream } from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabase } from "./db/database.service";
import { EdgeGatewayRpcHandlers } from "./edge-gateway-handlers";
import { ContainerAuthGateway } from "./features/account/auth/container-auth";
import { AdminApiGateway } from "./features/admin-cli/admin-api-gateway";
import { AgentToolsGateway } from "./features/agent-tools/agent-tools-gateway";
import { WebMcpGateway } from "./features/agent-tools/web-mcp-gateway";
import { CustomerApiGateway } from "./features/customer-api/customer-api-gateway";
import { onlyReleased } from "./features/feature-flags/backend/fixed-release-switches.test-utils";
import { CallerContextLive } from "./workspace-rpc-handlers";

const publicOrigin = "https://workspace.example";

const surfaces: (typeof HttpExchangeRequest.Type)["surface"][] = [
  "better-auth",
  "customer-api",
  "admin-api",
  "agent-tools",
  "web-mcp",
];

type Handler = (request: Request) => Promise<Response>;

const unusedAuth: Handler = async () => new Response(null, { status: 500 });

const gateways = ({
  auth = {
    publicOrigin,
    handler: unusedAuth,
    isTrustedOrigin: async () => true,
  },
  customerApi = null,
  agentTools = null,
  adminApi = null,
  webMcp = null,
}: {
  readonly auth?: Context.Service.Shape<typeof ContainerAuthGateway>;
  readonly customerApi?: Handler | null;
  readonly agentTools?: Handler | null;
  readonly adminApi?: Handler | null;
  readonly webMcp?: Handler | null;
}) =>
  Layer.succeedContext(
    Context.make(ContainerAuthGateway, auth).pipe(
      Context.add(CustomerApiGateway, customerApi),
      Context.add(AgentToolsGateway, agentTools),
      Context.add(AdminApiGateway, adminApi),
      Context.add(WebMcpGateway, webMcp)
    )
  );

const callerLayer = layerCallerContextClient({
  correlationId: crypto.randomUUID(),
  locale: "cs-CZ",
  clientAddress: Option.none(),
  userAgent: Option.none(),
});

const forward = (
  exchange: typeof HttpExchangeRequest.Type,
  gatewayLayer: ReturnType<typeof gateways>
) =>
  Effect.runPromise(
    RpcTest.makeClient(EdgeGatewayRpcs, { flatten: true }).pipe(
      Effect.flatMap((client) =>
        client("EdgeGateway.forward", exchange).pipe(Effect.exit)
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          EdgeGatewayRpcHandlers,
          CallerContextLive,
          callerLayer
        ).pipe(
          Layer.provide([
            gatewayLayer,
            onlyReleased(),
            Layer.mock(WorkspaceDatabase, {}),
          ])
        )
      )
    )
  );

const forwardStream = (exchange: typeof HttpExchangeRequest.Type) =>
  Effect.runPromise(
    RpcTest.makeClient(EdgeGatewayRpcs, { flatten: true }).pipe(
      Effect.flatMap((client) =>
        Stream.runCollect(client("EdgeGateway.forwardStream", exchange)).pipe(
          Effect.exit
        )
      ),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          EdgeGatewayRpcHandlers,
          CallerContextLive,
          callerLayer
        ).pipe(
          Layer.provide([
            gateways({ auth: null }),
            onlyReleased(),
            Layer.mock(WorkspaceDatabase, {}),
          ])
        )
      )
    )
  );

const failureTag = <A, E extends { readonly _tag: string }>(
  exit: Exit.Exit<A, E>
) => {
  expect(Exit.isFailure(exit)).toBe(true);
  if (Exit.isSuccess(exit)) return undefined;
  expect(Cause.hasDies(exit.cause)).toBe(false);
  return Option.getOrThrow(Cause.findErrorOption(exit.cause))._tag;
};

for (const surface of surfaces) {
  test(`rejects streamed ${surface} exchanges as a typed failure`, async () => {
    const exit = await forwardStream({
      surface,
      method: "POST",
      pathAndQuery: "/api/auth/sign-in/magic-link",
      headers: [],
    });
    expect(failureTag(exit)).toBe("GatewaySurfaceRejected");
  });
}

test("forwards a customer API exchange to the customer API handler", async () => {
  const received: Request[] = [];
  const exit = await forward(
    {
      surface: "customer-api",
      method: "POST",
      pathAndQuery: "/api/customer/account/profile?view=full",
      headers: [
        ["origin", publicOrigin],
        ["content-type", "application/json"],
      ],
      body: new TextEncoder().encode('{"name":"Synthetic"}'),
    },
    gateways({
      customerApi: async (request) => {
        received.push(request);
        const headers = new Headers({
          "cache-control": "private, no-store",
          "content-type": "application/json",
        });
        headers.append("set-cookie", "a=1; Path=/");
        headers.append("set-cookie", "b=2; Path=/");
        return new Response('{"ok":true}', { status: 201, headers });
      },
    })
  );
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isFailure(exit)) return;
  const [request] = received;
  expect(request?.url).toBe(
    `${publicOrigin}/api/customer/account/profile?view=full`
  );
  expect(request?.method).toBe("POST");
  expect(request?.headers.get("origin")).toBe(publicOrigin);
  expect(await request?.text()).toBe('{"name":"Synthetic"}');
  expect(exit.value.status).toBe(201);
  expect(new TextDecoder().decode(exit.value.body)).toBe('{"ok":true}');
  expect(exit.value.headers).toContainEqual([
    "cache-control",
    "private, no-store",
  ]);
  expect(exit.value.headers.filter(([name]) => name === "set-cookie")).toEqual([
    ["set-cookie", "a=1; Path=/"],
    ["set-cookie", "b=2; Path=/"],
  ]);
});

test.each([
  "/api/auth/get-session",
  "/api/customerx",
  "//evil.example/api/customer/a",
  "/api/customer\\..\\auth",
])("rejects the customer API path %s", async (pathAndQuery) => {
  const exit = await forward(
    { surface: "customer-api", method: "GET", pathAndQuery, headers: [] },
    gateways({
      customerApi: async () => new Response(null, { status: 200 }),
    })
  );
  expect(failureTag(exit)).toBe("GatewaySurfaceRejected");
});

test("answers 413 when the customer API body passes the policy limit", async () => {
  const exit = await forward(
    {
      surface: "customer-api",
      method: "PUT",
      pathAndQuery: "/api/customer/account/avatar",
      headers: [],
      body: new Uint8Array(httpExchangePolicies["customer-api"].bodyLimit + 1),
    },
    gateways({
      customerApi: async () => new Response(null, { status: 200 }),
    })
  );
  expect(Exit.isSuccess(exit) && exit.value.status).toBe(413);
});

test.each([
  { name: "the API does not serve it", auth: undefined, customerApi: null },
  {
    name: "no public origin is configured",
    auth: null,
    customerApi: async () => new Response(null, { status: 200 }),
  },
])("answers 503 for the customer API when $name", async (input) => {
  const exit = await forward(
    {
      surface: "customer-api",
      method: "GET",
      pathAndQuery: "/api/customer/account",
      headers: [],
    },
    gateways(input)
  );
  expect(Exit.isSuccess(exit) && exit.value.status).toBe(503);
});

test("forwards an admin API exchange to the admin API handler", async () => {
  const received: Request[] = [];
  const exit = await forward(
    {
      surface: "admin-api",
      method: "POST",
      pathAndQuery: "/api/v1/cli/discounts?limit=5",
      headers: [["content-type", "application/json"]],
      body: new TextEncoder().encode('{"code":"SYNTHETIC"}'),
    },
    gateways({
      adminApi: async (request) => {
        received.push(request);
        return new Response('{"ok":true}', { status: 201 });
      },
    })
  );
  expect(Exit.isSuccess(exit)).toBe(true);
  if (Exit.isFailure(exit)) return;
  const [request] = received;
  expect(request?.url).toBe(`${publicOrigin}/api/v1/cli/discounts?limit=5`);
  expect(request?.method).toBe("POST");
  expect(await request?.text()).toBe('{"code":"SYNTHETIC"}');
  expect(exit.value.status).toBe(201);
});

test("rejects an admin API exchange outside the CLI path", async () => {
  const exit = await forward(
    {
      surface: "admin-api",
      method: "GET",
      pathAndQuery: "/api/customer/account",
      headers: [],
    },
    gateways({ adminApi: async () => new Response(null, { status: 200 }) })
  );
  expect(failureTag(exit)).toBe("GatewaySurfaceRejected");
});

test("answers 503 for the admin API when the API does not serve it", async () => {
  const exit = await forward(
    {
      surface: "admin-api",
      method: "GET",
      pathAndQuery: "/api/v1/cli/session",
      headers: [],
    },
    gateways({})
  );
  expect(Exit.isSuccess(exit) && exit.value.status).toBe(503);
});

test("forwards an MCP request to the agent tools at its public URL", async () => {
  const received: Request[] = [];
  const exit = await forward(
    {
      surface: "agent-tools",
      method: "POST",
      pathAndQuery: "/api/mcp",
      headers: [
        ["content-type", "application/json"],
        ["mcp-protocol-version", "2026-01-26"],
        ["signature-agent", '"https://chatgpt.com"'],
        ["cookie", "better-auth.session_token=synthetic"],
      ],
      body: new TextEncoder().encode(
        '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
      ),
    },
    gateways({
      agentTools: async (request) => {
        received.push(request);
        return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
      },
    })
  );
  expect(Exit.isSuccess(exit) && exit.value.status).toBe(200);
  expect(received.map((request) => request.url)).toEqual([
    `${publicOrigin}/api/mcp`,
  ]);
  expect(received[0]?.headers.get("mcp-protocol-version")).toBe("2026-01-26");
  // The container classifies the caller's agent traffic from it.
  expect(received[0]?.headers.get("signature-agent")).toBe(
    '"https://chatgpt.com"'
  );
  expect(received[0]?.headers.get("cookie")).toBeNull();
});

test.each(["/api/mcp/web", "/api/mcpx", "/api/customer/account"])(
  "rejects the agent tools path %s",
  async (pathAndQuery) => {
    const exit = await forward(
      { surface: "agent-tools", method: "POST", pathAndQuery, headers: [] },
      gateways({
        agentTools: async () => new Response(null, { status: 200 }),
      })
    );
    expect(failureTag(exit)).toBe("GatewaySurfaceRejected");
  }
);

test("answers 503 for the agent tools when the API does not serve them", async () => {
  const exit = await forward(
    {
      surface: "agent-tools",
      method: "POST",
      pathAndQuery: "/api/mcp",
      headers: [],
    },
    gateways({})
  );
  expect(Exit.isSuccess(exit) && exit.value.status).toBe(503);
});

test("forwards a WebMCP request with only the customer session cookie", async () => {
  const received: Request[] = [];
  const exit = await forward(
    {
      surface: "web-mcp",
      method: "POST",
      pathAndQuery: "/api/mcp/web",
      headers: [
        ["content-type", "application/json"],
        ["origin", publicOrigin],
        ["authorization", "Bearer synthetic"],
        ["cookie", "better-auth.session_token=synthetic; other=dropped"],
      ],
      body: new TextEncoder().encode(
        '{"jsonrpc":"2.0","id":1,"method":"tools/list"}'
      ),
    },
    gateways({
      webMcp: async (request) => {
        received.push(request);
        return Response.json({ jsonrpc: "2.0", id: 1, result: { tools: [] } });
      },
    })
  );
  expect(Exit.isSuccess(exit) && exit.value.status).toBe(200);
  expect(received.map((request) => request.url)).toEqual([
    `${publicOrigin}/api/mcp/web`,
  ]);
  expect(received[0]?.headers.get("origin")).toBe(publicOrigin);
  expect(received[0]?.headers.get("authorization")).toBeNull();
  expect(received[0]?.headers.get("cookie")).toBe(
    "better-auth.session_token=synthetic"
  );
});

test.each(["/api/mcp", "/api/mcp/web/x", "/api/customer/account"])(
  "rejects the WebMCP path %s",
  async (pathAndQuery) => {
    const exit = await forward(
      { surface: "web-mcp", method: "POST", pathAndQuery, headers: [] },
      gateways({ webMcp: async () => new Response(null, { status: 200 }) })
    );
    expect(failureTag(exit)).toBe("GatewaySurfaceRejected");
  }
);

test("answers 503 for WebMCP when the API does not serve it", async () => {
  const exit = await forward(
    {
      surface: "web-mcp",
      method: "POST",
      pathAndQuery: "/api/mcp/web",
      headers: [],
    },
    gateways({})
  );
  expect(Exit.isSuccess(exit) && exit.value.status).toBe(503);
});
