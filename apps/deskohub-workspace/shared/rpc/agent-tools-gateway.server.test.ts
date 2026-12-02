import "@/shared/testing/workspace-test-env";

import { afterEach, expect, mock, test } from "bun:test";
import type {
  GatewaySurfaceRejected,
  HttpExchangeRequest,
  HttpExchangeResponse,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, type Schema } from "effect";

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");

const forwarded: (typeof HttpExchangeRequest.Type)[] = [];
const reply: Effect.Effect<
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
    run: (client: {
      readonly forward: (
        exchange: typeof HttpExchangeRequest.Type
      ) => typeof reply;
    }) => Effect.Effect<A, E>
  ) =>
    run({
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

const { forwardAgentTools } = await import("./agent-tools-gateway.server");

let transport: string | undefined;

const routeAgentTools = (
  request: Request,
  local: (request: Request) => Promise<Response>
) =>
  Effect.runPromise(
    forwardAgentTools(request, local).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            VERCEL_ENV: "production",
            ...(transport && { WORKSPACE_AGENT_TOOLS_TRANSPORT: transport }),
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

/** A JSON-RPC message without its version and id. */
type McpMessage = {
  readonly method: string;
  readonly params?: Schema.JsonObject;
};

const mcpRequest = (message: McpMessage) =>
  new Request("https://workspace.example/api/mcp", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "mcp-protocol-version": "2026-01-26",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 7, ...message }),
  });

const toolCall = () =>
  mcpRequest({
    method: "tools/call",
    params: { name: "list_offerings", arguments: { locale: "cs-CZ" } },
  });

const noLocal = mock(async (_request: Request) => new Response(null));

test.each([undefined, "local"])(
  "serves the request in-process when the transport is %s",
  async (setting) => {
    transport = setting;
    const local = mock(
      async (_request: Request) => new Response("local", { status: 200 })
    );
    const response = await routeAgentTools(toolCall(), local);
    expect(local).toHaveBeenCalledTimes(1);
    expect(checkRateLimit).not.toHaveBeenCalled();
    expect(forwarded).toHaveLength(0);
    expect(await response.text()).toBe("local");
  }
);

test("forwards a listing without checking the tool-call limit", async () => {
  transport = "rpc";
  const response = await routeAgentTools(
    mcpRequest({ method: "tools/list" }),
    noLocal
  );
  expect(checkRateLimit).not.toHaveBeenCalled();
  expect(
    forwarded.map(({ surface, method, pathAndQuery }) => ({
      surface,
      method,
      pathAndQuery,
    }))
  ).toEqual([
    { surface: "agent-tools", method: "POST", pathAndQuery: "/api/mcp" },
  ]);
  expect(response.status).toBe(200);
});

test("forwards an admitted tool call", async () => {
  transport = "rpc";
  await routeAgentTools(toolCall(), noLocal);
  expect(checkRateLimit).toHaveBeenCalledTimes(1);
  expect(forwarded).toHaveLength(1);
});

test.each([
  { name: "rate limited", limit: { rateLimited: true }, code: "rate_limited" },
  {
    name: "blocked",
    limit: { rateLimited: false, error: "blocked" as const },
    code: "rate_limited",
  },
  {
    name: "missing its rule",
    limit: { rateLimited: false, error: "not-found" as const },
    code: "service_unavailable",
  },
])(
  "answers a $name tool call at the edge without forwarding it",
  async ({ limit, code }) => {
    transport = "rpc";
    rateLimit = limit;
    const response = await routeAgentTools(toolCall(), noLocal);
    expect(forwarded).toHaveLength(0);
    expect(noLocal).not.toHaveBeenCalled();
    expect(await response.json()).toMatchObject({
      jsonrpc: "2.0",
      id: 7,
      result: { isError: true, structuredContent: { error: { code } } },
    });
  }
);
