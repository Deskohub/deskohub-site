import { afterEach, describe, expect, test } from "bun:test";
import { CoworkPassesReleaseGateForReminders } from "@deskohub/workspace-backend/features/email-campaigns/automation/backend/pass-reminder-release";
import {
  StandaloneFeatureFlagSourcesLayer,
  StandaloneHostFeatureFlagSources,
} from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "@deskohub/workspace-backend/features/passes/backend/cowork-passes-release-gate";
import { ConfiguredCloudTasksPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import type { QueueConsumer } from "@deskohub/workspace-backend/shared/backend/queue/queue-consumer";
import { QueuePublisher } from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { CurrentWorkspaceRequestHeaders } from "@deskohub/workspace-backend/shared/backend/workspace-request-context";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "@deskohub/workspace-backend/shared/calendar-resource-config";
import { ContainerCalendarResources } from "@deskohub/workspace-backend/shared/container-calendar";
import { previewExternalProviders } from "@deskohub/workspace-backend/shared/preview-external-providers";
import {
  generatePreviewApplicationSettings,
  previewApplicationSettingsVariable,
} from "@deskohub/workspace-cloud-run/preview-application-settings";
import { previewQueueTopics } from "@deskohub/workspace-cloud-run/preview-environment";
import { encodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import {
  type PreviewRole,
  previewGenerationHeader,
  previewProbePath,
  previewRpcPath,
} from "@deskohub/workspace-cloud-run/preview-generation";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { sha256Hex } from "@deskohub/workspace-cloud-run/sha256";
import { Context, Effect, Exit, Layer, Logger, Scope } from "effect";
import { HttpRouter, HttpServer, HttpServerResponse } from "effect/http";
import { workspaceHttpRouterOptions } from "./http-server";
import type { PreviewCacheTaskTransport } from "./preview-cache-task";
import {
  declaredProof,
  headerRecord,
  syntheticRpc,
} from "./preview-environment-routes.test-utils";
import {
  databaseUrl,
  envFor,
  foreignSigner,
  identityOf,
  later,
  own,
  sibling,
  signer,
  taskRequest,
  tokenFor,
} from "./preview-queue-task.test-utils";
import {
  type PreviewServiceServerDependencies,
  type PreviewServiceServerPublication,
  previewServiceServer,
  previewServiceServerRoutes,
} from "./preview-service-server";
import { startPreviewTestServer } from "./preview-service-server.test-utils";

const bindingVariable = "WORKSPACE_PREVIEW_RUNTIME_BINDING";
const paid = "workspace-paid-fulfillment";
const otherDatabaseUrl =
  "postgresql://synthetic:synthetic@ep-synthetic-queue-task-2.eu-central-1.aws.neon.tech/neondb?sslmode=require";

const originOf = (expected: PreviewProofTarget) =>
  `https://workspace-synthetic-${expected.prNumber}.vercel.app`;
const environmentIdOf = (expected: PreviewProofTarget) =>
  identityOf(expected).desired.resources.environment_id;
const ownSettings = generatePreviewApplicationSettings(environmentIdOf(own));
const siblingSettings = generatePreviewApplicationSettings(
  environmentIdOf(sibling)
);
const settingsFor = (expected: PreviewProofTarget = own) =>
  expected.prNumber === sibling.prNumber ? siblingSettings : ownSettings;

const recordFor = (
  expected: PreviewProofTarget = own,
  deploymentOrigin: string = originOf(expected)
) => {
  const bytes = encodePreviewEnvironmentBinding({
    expected,
    deployment: { id: expected.deploymentId, origin: deploymentOrigin },
  });
  if (!bytes) throw new Error("synthetic binding must encode");
  return new TextDecoder().decode(bytes);
};

/** One declared revision's env, including WORKSPACE_SERVICE_ROLE and DATABASE_URL. */
const revisionEnv = (
  role: PreviewRole,
  expected: PreviewProofTarget = own,
  options: {
    readonly record?: string;
    readonly deploymentOrigin?: string;
    readonly settingsText?: string;
    readonly connection?: string;
  } = {}
): Record<string, string | undefined> => {
  const deploymentOrigin = options.deploymentOrigin ?? originOf(expected);
  return {
    ...envFor(expected, role),
    DATABASE_URL: options.connection ?? databaseUrl,
    ...(role === "scheduler-worker"
      ? {}
      : {
          [previewApplicationSettingsVariable]:
            options.settingsText ?? settingsFor(expected),
        }),
    ...(role === "tasks-worker"
      ? {
          WORKSPACE_PREVIEW_CALLBACK_ORIGIN_SHA256: sha256Hex(deploymentOrigin),
        }
      : {}),
    [bindingVariable]: options.record ?? recordFor(expected, deploymentOrigin),
  };
};

const makePublisher = () => {
  const requests: string[] = [];
  const access = {
    get: Effect.sync(() => {
      requests.push("token");
      return "synthetic";
    }),
    invalidate: () => Effect.void,
  };
  const transport = Object.assign(
    async () => {
      requests.push("task");
      return Response.json({});
    },
    { preconnect: () => {} }
  );
  const publication: PreviewServiceServerPublication = { access, transport };
  return { requests, publication };
};

const publishingApiRoutes = (path: typeof previewRpcPath) =>
  HttpRouter.add(
    "POST",
    path,
    Effect.flatMap(QueuePublisher, (queue) =>
      queue.publish({
        topic: paid,
        message: {},
        options: { idempotencyKey: "synthetic" },
      })
    ).pipe(
      Effect.provide(ConfiguredCloudTasksPublisher),
      Effect.match({
        onSuccess: () => HttpServerResponse.empty({ status: 204 }),
        onFailure: () => HttpServerResponse.empty({ status: 503 }),
      })
    )
  );

const resources = (name: string, built: string[]) =>
  Layer.effect(
    CalendarResourceConfig,
    Effect.sync(() => {
      built.push(name);
      return {
        salesCalendarId: salesCalendarIdSchema.make(name),
        workspaceLimitationsCalendarId:
          workspaceLimitationsCalendarIdSchema.make(`${name}-limitations`),
      };
    })
  );

const world = () => {
  const calls: string[] = [];
  const rpc = syntheticRpc();
  const consume: QueueConsumer<never> = (delivery) =>
    Effect.sync(() => {
      calls.push(`consume ${delivery.topic}`);
      return { _tag: "Handled" };
    });
  const consumers = {
    "workspace-email-automation-unit": consume,
    [paid]: consume,
    "workspace-late-payment-recovery": consume,
    "workspace-reservation-hold-cleanup": consume,
  };
  const transport: PreviewCacheTaskTransport = {
    keys: async () => {
      calls.push("keys");
      return signer.publicKey;
    },
    mintIdToken: () => Effect.die("unexpected mint"),
    send: () => Effect.die("unexpected callback"),
  };
  return {
    calls,
    rpc,
    consumers,
    transport,
    api: () => ({ apiRoutes: rpc.apiRoutes }),
    tasks: () => ({ consumers, transport }),
    scheduler: () => ({}),
  };
};
type World = ReturnType<typeof world>;

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

const startServer = async (
  env: unknown,
  dependencies: unknown
): Promise<{
  readonly origin: string;
  readonly close: () => Promise<void>;
}> => {
  const { listener: origin, dispose: close } = await Reflect.apply(
    startPreviewTestServer,
    undefined,
    [env, dependencies]
  );
  cleanups.push(close);
  return { origin, close };
};

const serveInMemory = (env: unknown, dependencies: unknown) => {
  const routes = Reflect.apply(previewServiceServerRoutes, undefined, [
    env,
    dependencies,
  ]) as ReturnType<typeof previewServiceServerRoutes<never, never>>;
  const { handler, dispose } = HttpRouter.toWebHandler(
    routes,
    workspaceHttpRouterOptions
  );
  cleanups.push(dispose);
  return handler;
};

const httpGet = (origin: string, path: string, headers?: HeadersInit) =>
  fetch(`${origin}${path}`, { headers });

const httpProbe = (origin: string, generation: string | null) =>
  fetch(`${origin}${previewProbePath}`, {
    headers:
      generation === null ? {} : { [previewGenerationHeader]: generation },
  });

const httpRpc = (origin: string, generation: string | null) =>
  fetch(`${origin}${previewRpcPath}`, {
    method: "POST",
    body: "{}",
    headers:
      generation === null ? {} : { [previewGenerationHeader]: generation },
  });

const httpTask = (
  origin: string,
  topic: string,
  init: Parameters<typeof taskRequest>[1] = {}
) => {
  const req = taskRequest(topic, init);
  const path = new URL(req.url).pathname;
  return fetch(`${origin}${path}`, {
    method: req.method,
    headers: req.headers,
    body: req.method === "GET" ? undefined : req.body,
  });
};

const expectUnavailableHttp = async (w: World, origin: string) => {
  for (const path of ["/healthz", "/health"]) {
    const response = await httpGet(origin, path);
    expect(response.status).toBe(503);
    expect(headerRecord(response)["cache-control"]).toBe("private, no-store");
    expect(await response.text()).toBe("");
  }
  const { generation } = identityOf(own);
  expect((await httpProbe(origin, generation)).status).not.toBe(200);
  expect((await httpRpc(origin, generation)).status).not.toBe(200);
  for (const topic of previewQueueTopics) {
    expect((await httpTask(origin, topic)).status).not.toBe(200);
  }
  expect(w.rpc.builds).toEqual([]);
  expect(w.rpc.dispatches).toEqual([]);
  expect(w.calls).toEqual([]);
};

describe("previewServiceServer serves over ephemeral IPv4 loopback HTTP", () => {
  test("serves API health, generation proof, RPC and shuts down cleanly when scope closes", async () => {
    const w = world();
    const env = revisionEnv("api");
    const server = await startServer(env, w.api());

    // Bound exclusively to IPv4 loopback on an ephemeral port (ignoring PORT=8080).
    expect(server.origin).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
    expect(new URL(server.origin).port).not.toBe("8080");

    for (const path of ["/healthz", "/health"]) {
      const health = await httpGet(server.origin, path);
      expect(health.status).toBe(200);
      expect(await health.text()).toBe("ok");
      expect(headerRecord(health)["cache-control"]).toBe("private, no-store");
    }

    const { generation } = identityOf(own);
    const proof = await httpProbe(server.origin, generation);
    expect(proof.status).toBe(200);
    expect(await proof.json()).toEqual(declaredProof(own));

    const wrongProof = await httpProbe(
      server.origin,
      identityOf(later).generation
    );
    expect(wrongProof.status).toBe(503);
    expect(await wrongProof.text()).toBe("");

    const rpc = await httpRpc(server.origin, generation);
    expect(rpc.status).toBe(200);
    expect(await rpc.text()).toBe("synthetic rpc reply");
    expect(w.rpc.builds).toEqual([previewRpcPath]);
    expect(w.rpc.dispatches).toHaveLength(1);

    expect((await httpRpc(server.origin, null)).status).toBe(503);
    expect((await httpTask(server.origin, paid)).status).toBe(404);

    await server.close();
    await expect(httpGet(server.origin, "/healthz")).rejects.toThrow();
  });

  test("only the current host can supply calendar resources at request time", async () => {
    const built: string[] = [];
    const apiRoutes = (path: typeof previewRpcPath) =>
      HttpRouter.add(
        "POST",
        path,
        Effect.service(CalendarResourceConfig).pipe(
          Effect.provide(ContainerCalendarResources),
          Effect.match({
            onFailure: () => HttpServerResponse.empty({ status: 503 }),
            onSuccess: ({ salesCalendarId }) =>
              HttpServerResponse.text(salesCalendarId),
          })
        )
      );
    const ambient = previewExternalProviders({
      binding: new TextEncoder().encode(revisionEnv("api")[bindingVariable]),
      role: "api",
      calendarResources: resources("ambient", built),
    });
    const check = (external?: {
      calendarResources: ReturnType<typeof resources>;
    }) => {
      const routes = previewServiceServerRoutes(revisionEnv("api"), {
        apiRoutes,
        ...(external && { external }),
      }).pipe(Layer.provide(ambient), HttpRouter.provideRequest(ambient));
      const { handler, dispose } = HttpRouter.toWebHandler(
        routes,
        workspaceHttpRouterOptions
      );
      cleanups.push(dispose);
      return () =>
        handler(
          new Request(new URL(previewRpcPath, originOf(own)), {
            method: "POST",
            headers: { [previewGenerationHeader]: identityOf(own).generation },
          })
        );
    };
    const external = { calendarResources: resources("installed", built) };
    const request = check(external);
    external.calendarResources = resources("late", built);
    expect(built).toEqual([]);
    const response = await request();
    expect(response.status).toBe(200);
    expect(await response.text()).toBe("installed");
    expect((await check()()).status).toBe(503);
    expect(built).toEqual(["installed"]);
  });

  test("the API and task listener apply only the release map for their installation", async () => {
    const w = world();
    const featureFlags = {
      binding: recordFor(),
      overrides: { cowork_passes: true },
    };
    const apiRoutes = (path: typeof previewRpcPath) =>
      HttpRouter.add(
        "POST",
        path,
        CoworkPassesReleaseGate.isOpen.pipe(
          Effect.provide(
            CoworkPassesReleaseGateForRun.pipe(
              Layer.provide(StandaloneFeatureFlagSourcesLayer)
            )
          ),
          Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
          Effect.map((open) =>
            HttpServerResponse.empty({ status: open ? 204 : 403 })
          )
        )
      );
    const releases: boolean[] = [];
    const consume: QueueConsumer<never> = () =>
      CoworkPassesReleaseGate.isOpen.pipe(
        Effect.provide(
          CoworkPassesReleaseGateForReminders.pipe(
            Layer.provide(StandaloneHostFeatureFlagSources)
          )
        ),
        Effect.tap((open) => Effect.sync(() => releases.push(open))),
        Effect.as({ _tag: "Handled" } as const)
      );
    const api = await startServer(revisionEnv("api"), {
      apiRoutes,
      featureFlags,
    });
    const tasks = await startServer(revisionEnv("tasks-worker"), {
      ...w.tasks(),
      consumers: { ...w.consumers, [paid]: consume },
      featureFlags,
    });
    featureFlags.overrides.cowork_passes = false;
    expect((await httpRpc(api.origin, identityOf(own).generation)).status).toBe(
      204
    );
    expect((await httpTask(tasks.origin, paid)).status).toBe(200);
    expect(releases).toEqual([true]);

    const other = await startServer(revisionEnv("api", sibling), {
      apiRoutes,
      featureFlags,
    });
    expect((await httpGet(other.origin, "/healthz")).status).toBe(503);
  });

  test("handles API publication only when explicitly supplied", async () => {
    const { requests, publication } = makePublisher();
    const withPub = await startServer(revisionEnv("api"), {
      apiRoutes: publishingApiRoutes,
      publication,
    });
    expect(
      (await httpRpc(withPub.origin, identityOf(own).generation)).status
    ).toBe(204);
    expect(requests).toEqual(["token", "task"]);

    const omitted = makePublisher();
    const withoutPub = await startServer(revisionEnv("api"), {
      apiRoutes: publishingApiRoutes,
    });
    expect(
      (await httpRpc(withoutPub.origin, identityOf(own).generation)).status
    ).toBe(503);
    expect(omitted.requests).toEqual([]);

    const undefinedPub = await startServer(revisionEnv("api"), {
      apiRoutes: publishingApiRoutes,
      publication: undefined,
    });
    expect(
      (await httpRpc(undefinedPub.origin, identityOf(own).generation)).status
    ).toBe(503);
  });

  test("serves ordinary tasks-worker queue handling over HTTP and refuses unauthorized callers", async () => {
    const w = world();
    const server = await startServer(revisionEnv("tasks-worker"), w.tasks());
    expect(server.origin).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/);

    expect((await httpGet(server.origin, "/healthz")).status).toBe(200);
    expect((await httpTask(server.origin, paid)).status).toBe(200);
    expect(w.calls).toEqual(["keys", `consume ${paid}`]);

    const forged = await tokenFor({}, { key: foreignSigner.privateKey });
    expect(
      (
        await httpTask(server.origin, paid, {
          headers: { authorization: `Bearer ${forged}` },
        })
      ).status
    ).not.toBe(200);
    expect(
      (await httpTask(server.origin, paid, { expected: sibling })).status
    ).not.toBe(200);
    expect(w.calls.filter((call) => call !== "keys")).toEqual([
      `consume ${paid}`,
    ]);

    const { generation } = identityOf(own);
    expect((await httpProbe(server.origin, generation)).status).not.toBe(200);
    expect((await httpRpc(server.origin, generation)).status).not.toBe(200);

    await server.close();
    await expect(httpGet(server.origin, "/healthz")).rejects.toThrow();
  });

  test("forwards optional publication to tasks-worker consumers", async () => {
    const { requests, publication } = makePublisher();
    const w = world();
    const publishingConsume: QueueConsumer<never> = () =>
      Effect.flatMap(QueuePublisher, (queue) =>
        queue.publish({
          topic: paid,
          message: {},
          options: { idempotencyKey: "worker-synthetic" },
        })
      ).pipe(
        Effect.provide(ConfiguredCloudTasksPublisher),
        Effect.match({
          onSuccess: () => ({ _tag: "Handled" }) as const,
          onFailure: () => ({ _tag: "Invalid" }) as const,
        })
      );
    const server = await startServer(revisionEnv("tasks-worker"), {
      consumers: { ...w.consumers, [paid]: publishingConsume },
      transport: w.transport,
      publication,
    });
    const response = await httpTask(server.origin, paid);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: "handled" });
    expect(requests).toEqual(["token", "task"]);
  });

  test("serves scheduler-worker health only with empty dependencies", async () => {
    const server = await startServer(revisionEnv("scheduler-worker"), {});
    expect(server.origin).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/);

    for (const path of ["/healthz", "/health"]) {
      const health = await httpGet(server.origin, path);
      expect(health.status).toBe(200);
      expect(await health.text()).toBe("ok");
    }
    const { generation } = identityOf(own);
    expect((await httpProbe(server.origin, generation)).status).toBe(503);
    expect((await httpRpc(server.origin, generation)).status).toBe(503);
    expect((await httpTask(server.origin, paid)).status).toBe(404);

    await server.close();
    await expect(httpGet(server.origin, "/healthz")).rejects.toThrow();
  });

  test("separate installed APIs cannot reuse each other's provider in a shared MemoMap", async () => {
    const built: string[] = [];
    const scope = Scope.makeUnsafe();
    cleanups.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
    const memoMap = Effect.runSync(Layer.makeMemoMap);
    const apiRoutes = (path: typeof previewRpcPath) =>
      Layer.unwrap(
        Effect.map(CalendarResourceConfig, ({ salesCalendarId }) =>
          HttpRouter.add("POST", path, HttpServerResponse.text(salesCalendarId))
        )
      ).pipe(Layer.provide(ContainerCalendarResources));
    for (const [expected, label] of [
      [own, "one"],
      [sibling, "two"],
      [later, "updated"],
    ] as const) {
      const host = previewServiceServer(revisionEnv("api", expected), {
        apiRoutes,
        external: { calendarResources: resources(label, built) },
      });
      const service = await Effect.runPromise(
        Layer.buildWithMemoMap(
          host.pipe(Layer.provide(Logger.layer([]))),
          memoMap,
          scope
        )
      );
      const origin = HttpServer.formatAddress(
        Context.get(service, HttpServer.HttpServer).address
      );
      const response = await httpRpc(origin, identityOf(expected).generation);
      expect(response.status).toBe(200);
      expect(await response.text()).toBe(label);
    }
    expect(built).toEqual(["one", "two", "updated"]);
  });

  test("concurrent servers built with a shared MemoMap bind distinct loopback ports", async () => {
    const w = world();
    const scope = Scope.makeUnsafe();
    cleanups.push(() => Effect.runPromise(Scope.close(scope, Exit.void)));
    const memoMap = Effect.runSync(Layer.makeMemoMap);
    const quiet = Logger.layer([]);
    const [apiCtx, workerCtx] = await Effect.runPromise(
      Effect.all([
        Layer.buildWithMemoMap(
          previewServiceServer(revisionEnv("api"), w.api()).pipe(
            Layer.provide(quiet)
          ),
          memoMap,
          scope
        ),
        Layer.buildWithMemoMap(
          previewServiceServer(revisionEnv("tasks-worker"), w.tasks()).pipe(
            Layer.provide(quiet)
          ),
          memoMap,
          scope
        ),
      ])
    );
    const apiOrigin = HttpServer.formatAddress(
      Context.get(apiCtx, HttpServer.HttpServer).address
    );
    const workerOrigin = HttpServer.formatAddress(
      Context.get(workerCtx, HttpServer.HttpServer).address
    );
    expect(apiOrigin).not.toBe(workerOrigin);
    expect(
      (await httpProbe(apiOrigin, identityOf(own).generation)).status
    ).toBe(200);
    expect((await httpTask(workerOrigin, paid)).status).toBe(200);
  });
});

describe("previewServiceServerRoutes snapshots once and works standalone", () => {
  test("copies env and dependencies once and ignores later mutations", async () => {
    const w = world();
    const { requests, publication } = makePublisher();
    const env = revisionEnv("api");
    const deps: PreviewServiceServerDependencies = {
      apiRoutes: publishingApiRoutes,
      publication,
    };
    const handler = serveInMemory(env, deps);

    env.WORKSPACE_SERVICE_ROLE = "scheduler-worker";
    env.DATABASE_URL = otherDatabaseUrl;
    env[bindingVariable] = recordFor(sibling);
    Reflect.deleteProperty(deps, "apiRoutes");
    Reflect.deleteProperty(deps, "publication");
    Reflect.deleteProperty(publication, "transport");
    Reflect.deleteProperty(publication.access, "get");

    expect(
      (await handler(new Request("http://localhost/healthz"))).status
    ).toBe(200);
    expect(
      (
        await handler(
          new Request(`http://localhost${previewRpcPath}`, {
            method: "POST",
            body: "{}",
            headers: { [previewGenerationHeader]: identityOf(own).generation },
          })
        )
      ).status
    ).toBe(204);
    expect(requests).toEqual(["token", "task"]);

    const tasksEnv = revisionEnv("tasks-worker");
    const tasksDeps = w.tasks();
    const workerHandler = serveInMemory(tasksEnv, tasksDeps);
    tasksEnv[bindingVariable] = recordFor(sibling);
    Reflect.deleteProperty(tasksDeps.consumers, paid);
    Reflect.deleteProperty(tasksDeps.transport, "keys");
    expect((await workerHandler(taskRequest(paid))).status).toBe(200);
    expect(w.calls).toEqual(["keys", `consume ${paid}`]);
  });
});

describe("previewServiceServer fails closed on invalid input and mismatches", () => {
  test("rejects bad deployments, missing/mismatched DATABASE_URL, and role/env mismatches", async () => {
    const without = (name: string) => {
      const env = revisionEnv("api");
      Reflect.deleteProperty(env, name);
      return env;
    };
    for (const env of [
      without("WORKSPACE_SERVICE_ROLE"),
      { ...revisionEnv("api"), WORKSPACE_SERVICE_ROLE: "webhooks" },
      without("DATABASE_URL"),
      { ...revisionEnv("api"), DATABASE_URL: "" },
      revisionEnv("api", own, { connection: otherDatabaseUrl }),
      revisionEnv("api", own, { record: recordFor(later) }),
      revisionEnv("api", own, { record: recordFor(sibling) }),
      { ...revisionEnv("tasks-worker"), WORKSPACE_SERVICE_ROLE: "api" },
      without(previewApplicationSettingsVariable),
    ]) {
      const w = world();
      const server = await startServer(env, w.api());
      await expectUnavailableHttp(w, server.origin);
      await server.close();
    }
  });

  test("rejects wrong or extra dependencies, caller identity overrides, and invalid publication", async () => {
    const { requests, publication } = makePublisher();
    const w = world();

    const invalidCases: ReadonlyArray<readonly [PreviewRole, unknown]> = [
      ["api", {}],
      ["api", w.tasks()],
      ["api", { ...w.api(), ...w.tasks() }],
      ["api", { apiRoutes: "not-a-function" }],
      ["api", { ...w.api(), role: "api" }],
      ["api", { ...w.api(), databaseUrl }],
      ["api", { ...w.api(), binding: new Uint8Array([1]) }],
      ["api", { ...w.api(), expected: own }],
      ["api", { ...w.api(), target: own }],
      ["api", { ...w.api(), origin: originOf(own) }],
      ["api", { ...w.api(), deployment: { id: own.deploymentId } }],
      ["scheduler-worker", { external: {} }],
      ["tasks-worker", { ...w.tasks(), external: { checkoutPayment: "mock" } }],
      ["api", { ...w.api(), external: { paymentFinalization: "mock" } }],
      [
        "tasks-worker",
        { ...w.tasks(), external: { paymentFinalization: "nexi" } },
      ],
      [
        "tasks-worker",
        { ...w.tasks(), external: { paymentFinalization: undefined } },
      ],
      ["scheduler-worker", { external: { paymentFinalization: "mock" } }],
      ["api", { ...w.api(), external: { checkoutPayment: "nexi" } }],
      ["api", { ...w.api(), external: { checkoutPayment: undefined } }],
      ["api", { ...w.api(), external: null }],
      ["api", { ...w.api(), external: { binding: new Uint8Array() } }],
      ["api", { ...w.api(), external: { role: "api" } }],
      ["api", { ...w.api(), external: { dotypos: {} } }],
      ["api", { ...w.api(), external: { cloudinary: undefined } }],
      ["api", { ...w.api(), external: { cloudinary: {} } }],
      ["tasks-worker", { ...w.tasks(), external: { cloudinary: Layer.empty } }],
      ["scheduler-worker", { external: { cloudinary: Layer.empty } }],
      ["tasks-worker", { ...w.tasks(), external: { calendar: false } }],
      [
        "tasks-worker",
        { ...w.tasks(), external: Object.create({ calendar: Layer.empty }) },
      ],
      ["api", { ...w.api(), publication: null }],
      ["api", { ...w.api(), publication: {} }],
      ["api", { ...w.api(), publication: { access: publication.access } }],
      [
        "api",
        {
          ...w.api(),
          publication: { ...publication, extra: true },
        },
      ],
      [
        "api",
        {
          ...w.api(),
          publication: {
            access: { get: "not-effect", invalidate: () => Effect.void },
            transport: publication.transport,
          },
        },
      ],
      [
        "api",
        {
          ...w.api(),
          publication: {
            access: { ...publication.access, extra: true },
            transport: publication.transport,
          },
        },
      ],
      [
        "api",
        {
          ...w.api(),
          publication: {
            access: publication.access,
            transport: "not-a-function",
          },
        },
      ],
      [
        "api",
        {
          ...w.api(),
          publication: {
            access: { get: publication.access.get, invalidate: "not-fn" },
            transport: publication.transport,
          },
        },
      ],
      ["tasks-worker", {}],
      ["tasks-worker", w.api()],
      ["tasks-worker", { consumers: w.consumers }],
      ["tasks-worker", { transport: w.transport }],
      ["tasks-worker", { ...w.tasks(), apiRoutes: w.rpc.apiRoutes }],
      ["tasks-worker", { ...w.tasks(), role: "tasks-worker" }],
      [
        "tasks-worker",
        {
          consumers: { ...w.consumers, [paid]: "not-a-function" },
          transport: w.transport,
        },
      ],
      [
        "tasks-worker",
        {
          consumers: { ...w.consumers, extra: w.consumers[paid] },
          transport: w.transport,
        },
      ],
      [
        "tasks-worker",
        {
          consumers: w.consumers,
          transport: { ...w.transport, send: "not-a-function" },
        },
      ],
      [
        "tasks-worker",
        {
          consumers: w.consumers,
          transport: { ...w.transport, extra: () => {} },
        },
      ],
      ["tasks-worker", { ...w.tasks(), publication: {} }],
      ["scheduler-worker", w.api()],
      ["scheduler-worker", w.tasks()],
      ["scheduler-worker", { publication }],
      ["scheduler-worker", { publication: undefined }],
      ["scheduler-worker", { role: "scheduler-worker" }],
      ["scheduler-worker", null],
      ["scheduler-worker", undefined],
      ["scheduler-worker", []],
    ];

    for (const [role, deps] of invalidCases) {
      const server = await startServer(revisionEnv(role), deps);
      await expectUnavailableHttp(w, server.origin);
      await server.close();
    }
    expect(requests).toEqual([]);
  });

  test("never invokes getters and rejects symbols or inherited properties", async () => {
    const w = world();
    let getterCalls = 0;
    const withGetter = <T extends object>(fields: T, key: keyof T) =>
      Object.defineProperty({ ...fields }, key, {
        enumerable: true,
        get() {
          getterCalls++;
          return fields[key];
        },
      });

    const api = revisionEnv("api");
    const tasks = revisionEnv("tasks-worker");
    const { publication } = makePublisher();
    const inherited = Object.setPrototypeOf(
      { ...api },
      { DATABASE_URL: databaseUrl }
    );
    Reflect.deleteProperty(inherited, "DATABASE_URL");
    const throwing = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error("proxy trap");
        },
      }
    );

    for (const [env, deps] of [
      [withGetter(api, "WORKSPACE_SERVICE_ROLE"), w.api()],
      [withGetter(api, "DATABASE_URL"), w.api()],
      [api, withGetter(w.api(), "apiRoutes")],
      [api, { ...w.api(), publication: withGetter(publication, "access") }],
      [api, { ...w.api(), publication: withGetter(publication, "transport") }],
      [
        api,
        {
          ...w.api(),
          publication: {
            ...publication,
            access: withGetter(publication.access, "get"),
          },
        },
      ],
      [tasks, { ...w.tasks(), consumers: withGetter(w.consumers, paid) }],
      [tasks, { ...w.tasks(), transport: withGetter(w.transport, "keys") }],
      [{ ...api, WORKSPACE_EXTRA: 1 }, w.api()],
      [null, w.api()],
      [undefined, w.api()],
      [[], w.api()],
      ["api", w.api()],
      [throwing, w.api()],
      [{ ...api, [Symbol("extra")]: "x" }, w.api()],
      [inherited, w.api()],
    ] as const) {
      const server = await startServer(env, deps);
      await expectUnavailableHttp(w, server.origin);
      await server.close();
    }
    expect(getterCalls).toBe(0);
  });

  test("never reads WORKSPACE_SERVICE_ROLE, DATABASE_URL, binding or PORT from process.env", async () => {
    const w = world();
    const keys = [
      "WORKSPACE_SERVICE_ROLE",
      "DATABASE_URL",
      bindingVariable,
      "PORT",
    ] as const;
    const saved = Object.fromEntries(
      keys.map((key) => [key, process.env[key]])
    );
    process.env.WORKSPACE_SERVICE_ROLE = "api";
    process.env.DATABASE_URL = databaseUrl;
    process.env[bindingVariable] = recordFor(own);
    process.env.PORT = "8080";
    try {
      const env = revisionEnv("api");
      Reflect.deleteProperty(env, "WORKSPACE_SERVICE_ROLE");
      Reflect.deleteProperty(env, "DATABASE_URL");
      const server = await startServer(env, w.api());
      expect(server.origin).toMatch(/^http:\/\/127\.0\.0\.1:[1-9]\d*$/);
      expect(new URL(server.origin).port).not.toBe("8080");
      await expectUnavailableHttp(w, server.origin);
    } finally {
      for (const key of keys) {
        if (saved[key] === undefined) Reflect.deleteProperty(process.env, key);
        else process.env[key] = saved[key];
      }
    }
  });
});
