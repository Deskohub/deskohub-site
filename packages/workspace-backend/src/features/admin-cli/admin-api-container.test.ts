import { expect, test } from "bun:test";
import {
  CliInputInvalid,
  dhwVersionHeader,
} from "@deskohub/workspace-admin-api";
import { NodeHttpServer } from "@effect/platform-node";
import { ConfigProvider, Effect, Layer, Schema } from "effect";
import { HttpRouter, HttpServerRequest, HttpServerResponse } from "effect/http";
import {
  WorkspaceDatabase,
  type WorkspaceDatabase as WorkspaceDatabaseService,
} from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import {
  WorkspaceDatabaseAdvisoryLock,
  type WorkspaceDatabaseAdvisoryLock as WorkspaceDatabaseAdvisoryLockService,
} from "../../db/postgres-advisory-lock";
import {
  ContainerAuthGateway,
  type ContainerAuthGateway as ContainerAuthGatewayService,
} from "../account/auth/container-auth";
import {
  ReviewAccounts,
  type ReviewAccounts as ReviewAccountsService,
} from "../review-accounts/backend/review-accounts.repository";
import { AdminApiGatewayContainer } from "./admin-api-container";
import { AdminApiGateway } from "./admin-api-gateway";
import { minimumDhwVersions } from "./cli-client-version";

/** What the container's process provides; providers build per request. */
type Allowed =
  | ContainerAuthGatewayService
  | WorkspaceDatabaseService
  | WorkspaceDatabaseAdvisoryLockService
  | ReviewAccountsService;

const onlyAllowed: [Layer.Services<typeof AdminApiGatewayContainer>] extends [
  Allowed,
]
  ? true
  : false = true;

const processServices = Layer.mergeAll(
  // Building the gateway must not touch the database.
  Layer.succeed(WorkspaceDatabase, {
    get db(): never {
      throw new Error("The gateway read the database while booting");
    },
    transaction: () =>
      Effect.die(new Error("The gateway used the database while booting")),
  }),
  Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
  Layer.mock(ReviewAccounts)({})
);

const buildGateway = (auth: Layer.Layer<ContainerAuthGatewayService>) =>
  Effect.runPromise(
    Effect.gen(function* () {
      return yield* AdminApiGateway;
    }).pipe(
      Effect.provide(
        AdminApiGatewayContainer.pipe(
          Layer.provide(Layer.merge(auth, processServices))
        )
      )
    )
  );

test("the admin API gateway needs only process services to build", () => {
  expect(onlyAllowed).toBe(true);
});

test("without a public origin the admin API surface stays unserved", async () => {
  expect(
    await buildGateway(Layer.succeed(ContainerAuthGateway, null))
  ).toBeNull();
});

const configuredAuth = Layer.succeed(ContainerAuthGateway, {
  publicOrigin: "https://workspace.example.test",
  handler: async () => new Response(null, { status: 404 }),
  isTrustedOrigin: async () => false,
});

/**
 * Synthetic provider config supplied only through the enclosing ConfigProvider,
 * enough for the nested admin API router to build offline without live calls.
 */
const syntheticProviderConfig: Readonly<Record<string, string>> = {
  WORKSPACE_DEPLOYMENT_STAGE: "preview",
  CHECKOUT_PAY_STATE_KEYS: `test:${Buffer.alloc(32, 1).toString("base64url")}`,
  DATABASE_URL: "postgres://user:pass@127.0.0.1:1/db",
  IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "device",
  DOTYPOS_API_URL: "https://dotypos.example.test",
  DOTYPOS_BRANCH_ID: "branch",
  DOTYPOS_CLIENT_ID: "client",
  DOTYPOS_CLIENT_SECRET: "secret",
  DOTYPOS_CLOUD_ID: "cloud",
  DOTYPOS_EMPLOYEE_ID: "employee",
  DOTYPOS_REFRESH_TOKEN: "token",
  GOOGLE_CALENDAR_PRIVATE_KEY: "key",
  GOOGLE_CALENDAR_SALES_ID: "sales",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "service-account",
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "limitations",
  NEXI_API_ORIGIN: "https://nexi.example.test",
  NEXI_API_KEY: "synthetic-nexi-key",
};

/**
 * Allows repositories to read the `db` handle when the nested router builds
 * on first request, without connecting to a real database.
 */
const requestProcessServices = Layer.mergeAll(
  Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ).pipe(
    Layer.provide(
      databasePostgresLayer({
        connectionString: "postgres://127.0.0.1:1/synthetic",
        maxConnections: 1,
        applicationName: "admin-api-container-test",
      })
    )
  ),
  Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
  Layer.mock(ReviewAccounts)({})
);

test("builds a request handler without any provider configuration", async () => {
  const handler = await buildGateway(configuredAuth);
  expect(handler).toBeInstanceOf(Function);
});

const makeParentMiddlewareHarness = (
  envRecord: Readonly<Record<string, string>>
) => {
  const parentOnlyHeader = "x-parent-router-only";
  const parentObservedPaths: string[] = [];
  const observedConfigKeys = new Set<string>();
  const nestedResponses: Response[] = [];

  const parentMiddleware = HttpRouter.middleware((httpEffect) =>
    Effect.flatMap(HttpServerRequest.HttpServerRequest, (request) => {
      parentObservedPaths.push(request.url);
      if (request.headers[parentOnlyHeader] !== "expected") {
        return Effect.succeed(
          HttpServerResponse.empty({
            status: 503,
            headers: { "x-parent-rejected": "1" },
          })
        );
      }
      return Effect.map(
        httpEffect,
        HttpServerResponse.setHeader("x-parent-instrumented", "1")
      );
    })
  ).layer;

  const trustedConfigProvider = ConfigProvider.fromEnvRecord(envRecord).pipe(
    ConfigProvider.mapInput((path) => {
      observedConfigKeys.add(path.join("."));
      return path;
    })
  );

  const parentRoute = Layer.unwrap(
    Effect.gen(function* () {
      const adminApi = yield* AdminApiGateway;
      return HttpRouter.add(
        "GET",
        "/parent/admin-forward",
        Effect.gen(function* () {
          const request = yield* HttpServerRequest.HttpServerRequest;
          const targetPath = request.headers["x-target-path"];
          const dhwVersion = request.headers[dhwVersionHeader];
          if (adminApi === null || targetPath === undefined) {
            return HttpServerResponse.empty({ status: 500 });
          }
          const forwardedHeaders = new Headers();
          if (dhwVersion !== undefined) {
            forwardedHeaders.set(dhwVersionHeader, dhwVersion);
          }
          const response = yield* Effect.promise(() =>
            adminApi(
              new Request(`https://workspace.example.test${targetPath}`, {
                headers: forwardedHeaders,
              })
            )
          );
          nestedResponses.push(response);
          return HttpServerResponse.empty({ status: 204 });
        })
      );
    })
  );

  const parent = HttpRouter.toWebHandler(
    parentRoute.pipe(
      Layer.provide(
        AdminApiGatewayContainer.pipe(
          Layer.provide(Layer.merge(configuredAuth, requestProcessServices))
        )
      ),
      Layer.provide(parentMiddleware),
      Layer.provide(NodeHttpServer.layerHttpServices),
      Layer.provideMerge(ConfigProvider.layer(trustedConfigProvider))
    ),
    { disableLogger: true }
  );

  const forwardThroughParent = async (
    targetPath: string,
    dhwVersion?: string
  ) => {
    const headers = new Headers({
      [parentOnlyHeader]: "expected",
      "x-target-path": targetPath,
    });
    if (dhwVersion !== undefined) {
      headers.set(dhwVersionHeader, dhwVersion);
    }
    const offset = parentObservedPaths.length;
    const received = nestedResponses.length;
    const parentResponse = await parent.handler(
      new Request("https://workspace.example.test/parent/admin-forward", {
        headers,
      })
    );
    expect(parentResponse.status).toBe(204);
    expect(parentResponse.headers.get("x-parent-instrumented")).toBe("1");
    expect(parentObservedPaths.slice(offset)).toEqual([
      "/parent/admin-forward",
    ]);
    expect(nestedResponses.length).toBe(received + 1);
    const nested = nestedResponses.at(-1);
    if (nested === undefined) throw new Error("expected a nested response");
    expect(nested.headers.get("cache-control")).toBe("private, no-store");
    expect(nested.headers.has("x-parent-rejected")).toBe(false);
    expect(nested.headers.has("x-parent-instrumented")).toBe(false);
    return nested;
  };

  return { parent, observedConfigKeys, forwardThroughParent };
};

for (const configured of [false, true]) {
  const name = configured
    ? "uses the enclosing configuration only when a full administration route needs it"
    : "serves public CLI information and refuses signed-out sessions without external providers";
  test(name, async () => {
    const { parent, observedConfigKeys, forwardThroughParent } =
      makeParentMiddlewareHarness(configured ? syntheticProviderConfig : {});
    try {
      const rejected = await parent.handler(
        new Request("https://workspace.example.test/parent/admin-forward")
      );
      expect(rejected.status).toBe(503);
      expect(rejected.headers.get("x-parent-rejected")).toBe("1");

      const info = await forwardThroughParent("/api/v1/cli/info");
      expect(info.status).toBe(200);
      expect(await info.json()).toEqual({
        apiVersion: "v1",
        service: "deskohub-workspace",
        minimumDhwVersions,
      });
      const session = await forwardThroughParent("/api/v1/cli/session");
      expect(session.status).toBe(401);
      expect([...observedConfigKeys]).toEqual([]);
      if (!configured) return;

      // A provider-dependent group still enforces the CLI version and identity.
      const audiences = "/api/v1/cli/campaign-audiences";
      const missingVersion = await forwardThroughParent(audiences);
      expect(missingVersion.status).toBe(400);
      expect(
        Schema.decodeUnknownSync(CliInputInvalid)(await missingVersion.json())
      ).toMatchObject({
        message:
          "This dhw version is too old for email campaigns. Run `dhw update`.",
      });
      const supportedVersion =
        minimumDhwVersions["campaigns.listCampaignAudiences"];
      expect(supportedVersion).toBeDefined();
      const missingIdentity = await forwardThroughParent(
        audiences,
        supportedVersion
      );
      expect(missingIdentity.status).toBe(401);
      for (const key of [
        "WORKSPACE_DEPLOYMENT_STAGE",
        "DOTYPOS_API_URL",
        "NEXI_API_ORIGIN",
      ]) {
        expect(observedConfigKeys.has(key)).toBe(true);
      }
    } finally {
      await parent.dispose();
    }
  });
}
