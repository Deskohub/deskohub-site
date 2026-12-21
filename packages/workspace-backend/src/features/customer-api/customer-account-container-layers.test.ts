import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import { ConfigProvider, Effect, Layer } from "effect";
import { withWorkspaceRequestContext } from "../../shared/backend/workspace-request-context";
import { recordServerSpans } from "../../shared/recording-tracer.test-utils";
import { WorkspaceBackendLive } from "../../workspace-backend";
import { ContainerAccountReaders } from "../account/auth/container-auth";
import { CustomerAgentConnections } from "../account/backend/auth/customer-agent-connections.service";
import { CustomerPasskeys } from "../account/backend/auth/customer-passkeys.service";
import { CustomerAccountLayers } from "./customer-account-layers";
import { CustomerApiGateway } from "./customer-api-gateway";

test("the container's account Layers build nothing when imported", async () => {
  // No provider is configured here: importing must not read configuration,
  // open a connection, or build any provider.
  const { CustomerAccountContainerLayers } = await import(
    "./customer-account-container-layers"
  );

  expect(Layer.isLayer(CustomerAccountContainerLayers)).toBe(true);
});

const backend = WorkspaceBackendLive.pipe(
  Layer.provideMerge(
    Layer.succeed(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromEnvRecord({
        DATABASE_URL: "postgres://synthetic@127.0.0.1:1/synthetic",
        BETTER_AUTH_SECRETS: `1:${randomBytes(32).toString("base64url")}`,
        WORKSPACE_DEPLOYMENT_STAGE: "development",
        WORKSPACE_PUBLIC_ORIGIN: "http://localhost:3000",
        VERCEL_ENV: "development",
        NODE_ENV: "development",
      })
    )
  )
);

test("the customer gateway traces a signed-out request with the container tracer", async () => {
  const { CustomerApiGatewayContainer } = await import(
    "./customer-api-container"
  );
  const spans = recordServerSpans();
  const response = await Effect.runPromise(
    Effect.gen(function* () {
      const customer = yield* CustomerApiGateway;
      if (!customer) throw new Error("expected a configured customer gateway");
      return yield* Effect.promise(() =>
        customer(
          new Request("http://localhost:3000/api/customer/invoices", {
            headers: {
              origin: "http://localhost:3000",
              "x-deskohub-client": "workspace-customer-api",
            },
          })
        )
      );
    }).pipe(
      Effect.provide(
        CustomerApiGatewayContainer.pipe(
          Layer.provide(backend),
          Layer.provide(spans.layer)
        )
      )
    )
  );
  expect(response.status).toBe(401);
  expect(spans.requests).toEqual(["GET"]);
});

test("configured Better Auth supplies both account readers without opening a connection", async () => {
  const available = await Effect.runPromise(
    Effect.gen(function* () {
      const readers = yield* ContainerAccountReaders;
      if (readers === null) return false;
      return yield* Effect.all([
        CustomerPasskeys,
        CustomerAgentConnections,
      ]).pipe(Effect.provide(readers), Effect.as(true));
    }).pipe(Effect.provide(backend))
  );
  expect(available).toBe(true);
});

test("the container lists passkeys and assistants with each request's own headers", async () => {
  const { CustomerAccountContainerLayers } = await import(
    "./customer-account-container-layers"
  );
  const createdAt = "2026-01-01T00:00:00Z";
  const readers = ContainerAccountReaders.fromAuthority(
    {
      listPasskeys: async ({ headers }) => [
        { id: headers.get("x-caller"), createdAt },
      ],
      getOAuthConsents: async ({ headers }) => [
        {
          id: headers.get("x-caller"),
          clientId: "assistant",
          scopes: [],
          createdAt,
        },
      ],
    },
    { find: () => Effect.succeedNone }
  );
  const ids = await Effect.runPromise(
    Effect.gen(function* () {
      const { services } = yield* CustomerAccountLayers;
      const list = Effect.all({
        passkeys: Effect.flatMap(CustomerPasskeys, (reader) => reader.list),
        assistants: Effect.flatMap(
          CustomerAgentConnections,
          (reader) => reader.list
        ),
      }).pipe(
        Effect.provide(Layer.merge(services.passkeys, services.assistants))
      );
      return yield* Effect.forEach(
        ["first", "second"],
        (caller) =>
          list.pipe(
            withWorkspaceRequestContext(new Headers({ "x-caller": caller })),
            Effect.map(({ passkeys, assistants }) => [
              passkeys[0]?.id,
              assistants[0]?.id,
            ])
          ),
        { concurrency: "unbounded" }
      );
    }).pipe(
      Effect.provide(
        CustomerAccountContainerLayers.pipe(
          Layer.provide(Layer.merge(backend, readers))
        )
      )
    )
  );
  expect(ids).toEqual([
    ["first", "first"],
    ["second", "second"],
  ]);
});
