import "@/shared/testing/workspace-test-env";

import { afterEach, expect, mock, test } from "bun:test";
import {
  GatewaySurfaceRejected,
  type HttpExchangeRequest,
  type HttpExchangeResponse,
  httpExchangePolicies,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect } from "effect";

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");

const forwarded: (typeof HttpExchangeRequest.Type)[] = [];
let reply: Effect.Effect<
  typeof HttpExchangeResponse.Type,
  GatewaySurfaceRejected
> = Effect.succeed({ status: 200, headers: [], body: new Uint8Array() });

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

const { forwardCustomerApi } = await import("./customer-api-gateway.server");

let transport: string | undefined;

const routeCustomerApi = (
  request: Request,
  local: (request: Request) => Promise<Response>
) =>
  Effect.runPromise(
    forwardCustomerApi(request, local).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            VERCEL_ENV: "production",
            ...(transport && { WORKSPACE_CUSTOMER_API_TRANSPORT: transport }),
          })
        )
      )
    )
  );

const useTransport = (setting: string | undefined) => {
  transport = setting;
};

afterEach(() => {
  forwarded.length = 0;
  transport = undefined;
  reply = Effect.succeed({ status: 200, headers: [], body: new Uint8Array() });
});

const customerRequest = (init: RequestInit = {}) =>
  new Request("https://workspace.example/api/customer/account?view=full", init);

test.each([undefined, "local"])(
  "serves the request in-process when the transport is %s",
  async (transport) => {
    useTransport(transport);
    const local = mock(
      async (_request: Request) => new Response("local", { status: 200 })
    );
    const response = await routeCustomerApi(customerRequest(), local);
    expect(local).toHaveBeenCalledTimes(1);
    expect(forwarded).toHaveLength(0);
    expect(await response.text()).toBe("local");
  }
);

test("forwards the request through the gateway over rpc", async () => {
  useTransport("rpc");
  reply = Effect.succeed({
    status: 201,
    headers: [
      ["cache-control", "private, no-store"],
      ["set-cookie", "a=1; Path=/"],
      ["set-cookie", "b=2; Path=/"],
    ],
    body: new TextEncoder().encode('{"ok":true}'),
  });
  const local = mock(async (_request: Request) => new Response(null));
  const response = await routeCustomerApi(
    customerRequest({
      method: "POST",
      headers: {
        origin: "https://workspace.example",
        "content-type": "application/json",
      },
      body: '{"name":"Synthetic"}',
    }),
    local
  );
  expect(local).not.toHaveBeenCalled();
  const [exchange] = forwarded;
  expect(exchange?.surface).toBe("customer-api");
  expect(exchange?.method).toBe("POST");
  expect(exchange?.pathAndQuery).toBe("/api/customer/account?view=full");
  expect(new TextDecoder().decode(exchange?.body)).toBe('{"name":"Synthetic"}');
  expect(response.status).toBe(201);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.getSetCookie()).toEqual([
    "a=1; Path=/",
    "b=2; Path=/",
  ]);
  expect(await response.text()).toBe('{"ok":true}');
});

test("answers 404 when the backend rejects the exchange", async () => {
  useTransport("rpc");
  reply = Effect.fail(new GatewaySurfaceRejected());
  const response = await routeCustomerApi(
    customerRequest(),
    async () => new Response(null)
  );
  expect(response.status).toBe(404);
});

test("answers 413 for a body over the surface limit without forwarding", async () => {
  useTransport("rpc");
  const response = await routeCustomerApi(
    customerRequest({
      method: "PUT",
      body: new Uint8Array(httpExchangePolicies["customer-api"].bodyLimit + 1),
    }),
    async () => new Response(null)
  );
  expect(response.status).toBe(413);
  expect(forwarded).toHaveLength(0);
});
