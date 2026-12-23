import { expect, test } from "bun:test";
import { randomBytes } from "node:crypto";
import {
  CliInputInvalid,
  dhwVersionHeader,
  StartedCliAuthentication,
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
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import {
  bindingFor,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
import { recordServerSpans } from "../../shared/recording-tracer.test-utils";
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

const buildGateway = (
  auth: Layer.Layer<ContainerAuthGatewayService>,
  services = processServices
) =>
  Effect.runPromise(
    AdminApiGateway.pipe(
      Effect.provide(
        AdminApiGatewayContainer.pipe(
          Layer.provide(Layer.merge(auth, services))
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
const syntheticAdministrationSettings = {
  WORKSPACE_DEPLOYMENT_STAGE: "preview",
  CHECKOUT_PAY_STATE_KEYS: `test:${Buffer.alloc(32, 1).toString("base64url")}`,
  IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "device",
  NEXI_API_ORIGIN: "https://nexi.example.test",
  NEXI_API_KEY: "synthetic-nexi-key",
};

const syntheticProviderConfig: Readonly<Record<string, string>> = {
  ...syntheticAdministrationSettings,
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
        connectionString: "postgres://synthetic@127.0.0.1:1/synthetic",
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

test("the CLI answers HEAD and runs its handshake without booking providers", async () => {
  const database = await makeRecordingWorkspaceDatabase(() => []);
  const spans = recordServerSpans();
  const handler = await buildGateway(
    configuredAuth,
    Layer.mergeAll(
      database.layer,
      Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
      Layer.mock(ReviewAccounts)({}),
      ConfigProvider.layer(ConfigProvider.fromUnknown({})),
      spans.layer
    )
  );
  if (!handler) throw new Error("expected a configured CLI gateway");
  const request = async (path: string, init?: RequestInit) => {
    const response = await handler(
      new Request(`https://workspace.example.test/api/v1/cli/${path}`, init)
    );
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    return response;
  };
  const head = await request("info", { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  const start = await request("auth", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      challenge: randomBytes(32).toString("base64url"),
      clientName: "test client",
      cliVersion: "1.0.0",
      buildTarget: "development",
    }),
  });
  expect(start.status).toBe(201);
  const { code } = Schema.decodeUnknownSync(StartedCliAuthentication)(
    await start.json()
  );
  // The recording database has no matching session or approval.
  const status = await request(`status?code=${code}`);
  expect(status.status).toBe(200);
  expect(await status.json()).toEqual({ authStatus: "expired" });
  const grant = await request("grant", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code,
      grantToken: randomBytes(32).toString("base64url"),
      verifier: randomBytes(32).toString("base64url"),
    }),
  });
  expect(grant.status).toBe(401);
  expect(spans.requests).toEqual(["HEAD", "POST", "GET", "POST"]);
});

const makeParentMiddlewareHarness = (
  envRecord: Readonly<Settings>,
  providers: Layer.Layer<never> = Layer.empty
) => {
  const parentOnlyHeader = "x-parent-router-only";
  const parentObservedPaths: string[] = [];
  const observedConfigKeys = new Set<string>();
  const nestedResponses: Response[] = [];
  const spans = recordServerSpans();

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
          Layer.provide(Layer.merge(spans.layer, providers)),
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
    const traced = spans.requests.length;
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
    expect(spans.requests.slice(traced)).toEqual(["GET"]);
    const nested = nestedResponses.at(-1);
    if (nested === undefined) throw new Error("expected a nested response");
    expect(nested.headers.get("cache-control")).toBe("private, no-store");
    expect(nested.headers.has("x-parent-rejected")).toBe(false);
    expect(nested.headers.has("x-parent-instrumented")).toBe(false);
    return nested;
  };

  return { parent, observedConfigKeys, forwardThroughParent };
};

test("the full admin API starts on installed booking providers without reading ordinary credentials", async () => {
  const runtime = runtimeFor(1878);
  const preview = makePreviewHarness("admin");
  const { parent, observedConfigKeys, forwardThroughParent } =
    makeParentMiddlewareHarness(
      { ...syntheticAdministrationSettings, ...runtimeSettingsFor(runtime) },
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
        dotypos: preview.dotypos,
        calendar: preview.calendar,
        calendarResources: preview.calendarResources,
      })
    );
  try {
    const audiences = "/api/v1/cli/campaign-audiences";
    expect((await forwardThroughParent(audiences)).status).toBe(400);
    const signedOut = await forwardThroughParent(
      audiences,
      minimumDhwVersions["campaigns.listCampaignAudiences"]
    );
    expect(signedOut.status).toBe(401);
    expect(preview.builds).toEqual({
      calendar: 1,
      calendarResources: 1,
      dotypos: 1,
    });
    expect(
      [...observedConfigKeys].filter((key) =>
        /^(DOTYPOS_|GOOGLE_CALENDAR_)/.test(key)
      )
    ).toEqual([]);
  } finally {
    await parent.dispose();
  }
});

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
      expect(observedConfigKeys.has("DATABASE_URL")).toBe(false);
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
