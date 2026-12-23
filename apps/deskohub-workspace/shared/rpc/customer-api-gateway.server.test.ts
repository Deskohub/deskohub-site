import "@/shared/testing/workspace-test-env";

import { afterAll, afterEach, describe, expect, mock, test } from "bun:test";
import {
  GatewaySurfaceRejected,
  type HttpExchangeRequest,
  type HttpExchangeResponse,
  httpExchangePolicies,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Logger, References } from "effect";
import { AnalyticsPersonAnonymisation } from "@/features/account/backend/analytics-person-anonymisation";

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

const anonymised: string[] = [];
let anonymisationFails = false;
const recordAnonymisation = (reason: string) => (accountId: string) =>
  anonymisationFails
    ? Effect.die(new Error("Synthetic anonymisation failure"))
    : Effect.sync(() => void anonymised.push(`${reason}:${accountId}`));
const originalAnonymisation = AnalyticsPersonAnonymisation.Live;
AnalyticsPersonAnonymisation.Live = Layer.mock(AnalyticsPersonAnonymisation, {
  anonymiseDeletedAccount: recordAnonymisation("deleted"),
  anonymiseWithdrawnAccount: recordAnonymisation("withdrawn"),
});
afterAll(() => {
  AnalyticsPersonAnonymisation.Live = originalAnonymisation;
});

const logged: string[] = [];
const recordLogs = Logger.layer([
  Logger.make(({ message, fiber }) => {
    const annotations = fiber.getRef(References.CurrentLogAnnotations);
    logged.push(JSON.stringify([message, annotations]));
  }),
]);

const { forwardCustomerApi } = await import("./customer-api-gateway.server");

let transport: string | undefined;

const routeCustomerApi = (
  request: Request,
  local: (request: Request) => Promise<Response>
) =>
  Effect.runPromise(
    forwardCustomerApi(request, local).pipe(
      Effect.provide(recordLogs),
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
  anonymised.length = 0;
  anonymisationFails = false;
  logged.length = 0;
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

describe("the PostHog person of an account the app deleted or withdrew", () => {
  const forwardMutation = (
    { path, method }: { readonly path: string; readonly method: string },
    answer: Readonly<Record<string, boolean | string>>,
    personAnonymisation?: (typeof HttpExchangeResponse.Type)["personAnonymisation"]
  ) => {
    transport = "rpc";
    reply = Effect.succeed({
      status: 200,
      headers: [["set-cookie", "session=; Path=/"]],
      body: new TextEncoder().encode(JSON.stringify(answer)),
      ...(personAnonymisation && { personAnonymisation }),
    });
    return routeCustomerApi(
      new Request(`https://workspace.example/api/customer${path}`, {
        method,
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      async () => new Response(null)
    );
  };
  const deletion = { path: "/account/deletion", method: "POST" };
  const preference = { path: "/account/analytics-preference", method: "PUT" };
  const withdrawal = { granted: false, decidedAt: "2026-12-22T10:00:00.000Z" };

  test("is anonymised after a deletion", async () => {
    const response = await forwardMutation(
      deletion,
      { status: "deleted" },
      { reason: "deleted-account", accountId: "synthetic-account" }
    );
    expect(anonymised).toEqual(["deleted:synthetic-account"]);
    expect(await response.json()).toEqual({ status: "deleted" });
    expect(response.headers.getSetCookie()).toEqual(["session=; Path=/"]);
    expect(logged).toEqual([]);
  });

  test("is anonymised after an analytics withdrawal", async () => {
    const response = await forwardMutation(preference, withdrawal, {
      reason: "withdrawn-account",
      accountId: "synthetic-account",
    });
    expect(anonymised).toEqual(["withdrawn:synthetic-account"]);
    expect(await response.json()).toEqual(withdrawal);
    expect(logged).toEqual([]);
  });

  test.each([
    [deletion, "deleted-account", "account.deletion"],
    [preference, "withdrawn-account", "account.analytics-withdrawal"],
  ] as const)(
    "leaves a record without the account when %o can't be anonymised",
    async (endpoint, reason, operation) => {
      anonymisationFails = true;
      const response = await forwardMutation(endpoint, withdrawal, {
        reason,
        accountId: "synthetic-account",
      });
      expect(response.status).toBe(200);
      expect(logged).toHaveLength(1);
      expect(logged[0]).not.toContain("synthetic-account");
      // A withdrawal's own request already logs and absorbs its failure.
      expect(logged[0]).toContain(
        reason === "deleted-account"
          ? `${operation}.forwarded-anonymisation-failed`
          : "posthog_person_anonymisation_request_failed"
      );
    }
  );

  test.each([
    [deletion, { status: "deleted" }, "account.deletion"],
    [preference, withdrawal, "account.analytics-withdrawal"],
  ])(
    "leaves a record when the backend requests nothing for %o",
    async (endpoint, answer, operation) => {
      const response = await forwardMutation(endpoint, answer);
      expect(await response.json()).toEqual(answer);
      expect(anonymised).toEqual([]);
      expect(logged).toHaveLength(1);
      expect(logged[0]).toContain(
        `${operation}.forwarded-anonymisation-missing`
      );
    }
  );

  test.each([
    [deletion, { status: "refused" }],
    [preference, { ...withdrawal, granted: true }],
    [{ path: "/account/locale", method: "PUT" }, withdrawal],
  ])("is left alone by %o answering %o", async (endpoint, answer) => {
    await forwardMutation(endpoint, answer);
    expect(anonymised).toEqual([]);
    expect(logged).toEqual([]);
  });
});
