import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  DotyposCloudIdSchema,
  DotyposCustomerIdSchema,
  DotyposService,
  DotyposTableIdSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { GoogleCalendarService } from "@deskohub/google-calendar";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import { testEmailAddress } from "@deskohub/test-email";
import { encodePreviewEnvironmentBinding } from "@deskohub/workspace-cloud-run/preview-environment-binding";
import type { PreviewRole } from "@deskohub/workspace-cloud-run/preview-generation";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import {
  ConfigProvider,
  Context,
  Data,
  Effect,
  Exit,
  Layer,
  Redacted,
} from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { AdvisoryAvailabilityInventory } from "../features/reservation/backend/availability-inventory";
import { runtimeFor } from "./backend/queue/preview-task.test-utils";
import { CacheInvalidation } from "./cache-invalidation";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "./calendar-resource-config";
import { ContainerAvailabilityInventory } from "./container-availability-inventory";
import {
  ContainerCalendarResources,
  ContainerCheckoutGoogleCalendar,
  ContainerGoogleCalendar,
} from "./container-calendar";
import { ContainerDotypos } from "./container-dotypos";
import { containerWebHandlerHost } from "./container-web-handler";
import {
  type PreviewExternalProviderName,
  PreviewExternalProviders,
  previewExternalProviders,
} from "./preview-external-providers";
import { toWebHandler } from "./web-handler";

type Runtime = ReturnType<typeof runtimeFor>;
type Settings = Record<string, string | undefined>;

const ordinaryProviderSettings: Settings = {
  DOTYPOS_API_URL: "https://dotypos.invalid",
  DOTYPOS_BRANCH_ID: "synthetic-branch",
  DOTYPOS_CLIENT_ID: "synthetic-client",
  DOTYPOS_CLIENT_SECRET: "synthetic-secret",
  DOTYPOS_CLOUD_ID: "synthetic-cloud",
  DOTYPOS_EMPLOYEE_ID: "synthetic-employee",
  DOTYPOS_REFRESH_TOKEN: "synthetic-refresh-token",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: testEmailAddress("preview-calendar"),
  GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-private-key",
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "ordinary-limitations-calendar",
  GOOGLE_CALENDAR_SALES_ID: "ordinary-sales-calendar",
};

const disabledFailureFor = (provider: PreviewExternalProviderName) => ({
  _tag: "ConfigError",
  cause: {
    _tag: "SourceError",
    message: `Preview external provider "${provider}" is disabled for this runtime.`,
  },
});

const bindingFor = ({ input }: Runtime) => {
  const bytes = encodePreviewEnvironmentBinding({
    expected: { ...input.expected },
    deployment: {
      id: input.expected.deploymentId,
      origin: `https://deskohub-synthetic-${input.expected.prNumber}.vercel.app`,
    },
  });
  if (!bytes) throw new Error("the synthetic binding must encode");
  return bytes;
};

const settingsFor = ({ input }: Runtime): Settings => ({
  ...ordinaryProviderSettings,
  ...input.env,
  DATABASE_URL: Redacted.value(input.databaseUrl),
});

const configured = (settings: Settings) =>
  ConfigProvider.layer(
    ConfigProvider.fromUnknown(
      Object.fromEntries(
        Object.entries(settings).filter(([, value]) => value !== undefined)
      )
    )
  );

const makePreviewHarness = (label: string) => {
  const builds = { dotypos: 0, calendarResources: 0, calendar: 0 };
  const releases = { dotypos: 0, calendarResources: 0, calendar: 0 };
  const calendarQueries: string[] = [];
  const inMemory = makeInMemoryDotypos({
    tables: [
      {
        id: DotyposTableIdSchema.make(`table-${label}`),
        _cloudId: DotyposCloudIdSchema.make("synthetic-cloud"),
        name: `Table ${label}`,
        seats: "4",
      },
    ],
  });

  const dotypos = Layer.effect(
    DotyposService,
    Effect.acquireRelease(
      Effect.sync(() => {
        builds.dotypos++;
        return inMemory.service;
      }),
      () =>
        Effect.sync(() => {
          releases.dotypos++;
        })
    )
  );

  const calendarResources = Layer.effect(
    CalendarResourceConfig,
    Effect.acquireRelease(
      Effect.sync(() => {
        builds.calendarResources++;
        return {
          workspaceLimitationsCalendarId:
            workspaceLimitationsCalendarIdSchema.make(`${label}-limitations`),
          salesCalendarId: salesCalendarIdSchema.make(`${label}-sales`),
        };
      }),
      () =>
        Effect.sync(() => {
          releases.calendarResources++;
        })
    )
  );

  const calendar = Layer.effect(
    GoogleCalendarService,
    Effect.acquireRelease(
      Effect.sync(() => {
        builds.calendar++;
        return {
          listEvents: ({ calendarId }) =>
            Effect.sync(() => {
              calendarQueries.push(`${label}:${calendarId}`);
              return [];
            }),
          watchEvents: () => Effect.die("watchEvents is unused in test"),
        };
      }),
      () =>
        Effect.sync(() => {
          releases.calendar++;
        })
    )
  );

  return {
    inMemory,
    dotypos,
    calendarResources,
    calendar,
    builds,
    releases,
    calendarQueries,
  };
};

const untypedProviders = (
  ...args: unknown[]
): Layer.Layer<PreviewExternalProviders> =>
  Reflect.apply(previewExternalProviders, undefined, args);

const forgedProviders = (
  ...service: unknown[]
): Layer.Layer<PreviewExternalProviders> =>
  Reflect.apply(Layer.succeed, undefined, [
    PreviewExternalProviders,
    ...service,
  ]);

const providersFor = (
  runtime: Runtime,
  h: ReturnType<typeof makePreviewHarness>,
  role: PreviewRole = runtime.input.role
) =>
  untypedProviders({
    binding: bindingFor(runtime),
    role,
    dotypos: h.dotypos,
    calendarResources: h.calendarResources,
    calendar: h.calendar,
  });

const buildContainerLayer = <A, E>(
  layer: Layer.Layer<A, E>,
  settings: Settings,
  providers: Layer.Layer<PreviewExternalProviders> | undefined
) =>
  Effect.scoped(Layer.build(layer)).pipe(
    Effect.provide(Layer.merge(providers ?? Layer.empty, configured(settings))),
    Effect.result,
    Effect.runPromise
  );

const allContainerLayers: readonly {
  readonly layer: Layer.Layer<never, unknown>;
  readonly provider: PreviewExternalProviderName;
}[] = [
  { layer: ContainerDotypos, provider: "dotypos" },
  { layer: ContainerCalendarResources, provider: "calendarResources" },
  { layer: ContainerGoogleCalendar, provider: "calendar" },
  { layer: ContainerCheckoutGoogleCalendar, provider: "calendar" },
];

const expectDisabledAll = async (
  settings: Settings,
  providers: Layer.Layer<PreviewExternalProviders>,
  h?: ReturnType<typeof makePreviewHarness>
) => {
  for (const { layer, provider } of allContainerLayers) {
    const result = await buildContainerLayer(layer, settings, providers);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: disabledFailureFor(provider),
    });
    const output = Bun.inspect(result, { depth: 10 });
    expect(output).not.toContain("synthetic:synthetic");
    expect(output).not.toContain("synthetic-refresh-token");
    expect(output).not.toContain("synthetic-private-key");
  }
  if (h) {
    expect(h.builds).toEqual({ dotypos: 0, calendarResources: 0, calendar: 0 });
  }
};

let globalFetch: ReturnType<typeof spyOn>;
beforeEach(() => {
  globalFetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      () => Promise.reject(new Error("the global fetch must stay unused")),
      { preconnect: globalThis.fetch.preconnect }
    )
  );
});
afterEach(() => {
  expect(globalFetch).not.toHaveBeenCalled();
  globalFetch.mockRestore();
});

test("both api and tasks-worker roles resolve verified preview providers and apply ReservationWriteInvalidation", async () => {
  for (const role of ["api", "tasks-worker"] as const) {
    const runtime = runtimeFor(1878, role);
    const h = makePreviewHarness(`pr1878-${role}`);
    const invalidated: string[][] = [];
    const cacheInvalidation = Layer.succeed(CacheInvalidation, {
      invalidate: (tags) =>
        Effect.sync(() => {
          invalidated.push([...tags]);
        }),
    });

    const previewEnv = Layer.mergeAll(
      providersFor(runtime, h),
      configured(settingsFor(runtime)),
      cacheInvalidation
    );

    const outcome = await Effect.gen(function* () {
      const dotypos = yield* DotyposService;
      const resources = yield* CalendarResourceConfig;
      const calendar = yield* GoogleCalendarService;
      const tables = yield* dotypos.getTables();
      const created = yield* dotypos.createReservation({
        customerId: DotyposCustomerIdSchema.make("cust-1"),
        tableId: DotyposTableIdSchema.make(`table-pr1878-${role}`),
        seats: 2,
        startDate: new Date("2099-07-01T08:00:00Z"),
        endDate: new Date("2099-07-01T10:00:00Z"),
        status: "NEW",
      });
      yield* dotypos.confirmReservation(created.id);
      yield* calendar.listEvents({
        calendarId: resources.workspaceLimitationsCalendarId,
        from: plainDateStringSchema.make("2099-07-01"),
        to: plainDateStringSchema.make("2099-07-01"),
      });
      return { tables, resources };
    }).pipe(
      Effect.provide(
        Layer.mergeAll(
          ContainerDotypos,
          ContainerCalendarResources,
          ContainerGoogleCalendar
        ).pipe(Layer.provideMerge(previewEnv))
      ),
      Effect.runPromise
    );

    expect(outcome.tables.map((t) => t.name)).toEqual([`Table pr1878-${role}`]);
    expect(outcome.resources).toEqual({
      workspaceLimitationsCalendarId: workspaceLimitationsCalendarIdSchema.make(
        `pr1878-${role}-limitations`
      ),
      salesCalendarId: salesCalendarIdSchema.make(`pr1878-${role}-sales`),
    });
    expect(h.calendarQueries).toEqual([
      `pr1878-${role}:pr1878-${role}-limitations`,
    ]);
    expect(invalidated).toEqual([
      [workspaceCacheTags.reservations, workspaceCacheTags.reservationRecords],
      [workspaceCacheTags.reservationRecords],
    ]);

    // Checkout calendar also uses the verified preview calendar layer.
    await Effect.flatMap(GoogleCalendarService, (calendar) =>
      calendar.listEvents({
        calendarId: workspaceLimitationsCalendarIdSchema.make(
          `pr1878-${role}-checkout`
        ),
        from: plainDateStringSchema.make("2099-07-01"),
        to: plainDateStringSchema.make("2099-07-01"),
      })
    ).pipe(
      Effect.provide(
        ContainerCheckoutGoogleCalendar.pipe(
          Layer.provide(
            Layer.merge(
              providersFor(runtime, h),
              configured(settingsFor(runtime))
            )
          )
        )
      ),
      Effect.runPromise
    );
    expect(h.calendarQueries).toEqual([
      `pr1878-${role}:pr1878-${role}-limitations`,
      `pr1878-${role}:pr1878-${role}-checkout`,
    ]);
  }
});

test("ReservationWriteInvalidation still runs when a preview Dotypos write fails", async () => {
  const runtime = runtimeFor(1878, "api");
  const invalidated: string[][] = [];
  const failingDotypos = DotyposServiceMock({
    createReservation: () =>
      Effect.fail(
        new DotyposUnavailable({
          operation: "createReservation",
          reason: "transport",
          message: "synthetic failure",
        })
      ),
  });

  const result = await Effect.flatMap(DotyposService, (dotypos) =>
    dotypos.createReservation({
      customerId: DotyposCustomerIdSchema.make("cust-1"),
      tableId: DotyposTableIdSchema.make("table-1"),
      seats: 1,
      startDate: new Date("2099-07-01T08:00:00Z"),
      endDate: new Date("2099-07-01T09:00:00Z"),
      status: "NEW",
    })
  ).pipe(
    Effect.provide(
      ContainerDotypos.pipe(
        Layer.provideMerge(
          Layer.mergeAll(
            previewExternalProviders({
              binding: bindingFor(runtime),
              role: "api",
              dotypos: failingDotypos,
            }),
            configured(settingsFor(runtime)),
            Layer.succeed(CacheInvalidation, {
              invalidate: (tags) =>
                Effect.sync(() => {
                  invalidated.push([...tags]);
                }),
            })
          )
        )
      )
    ),
    Effect.result,
    Effect.runPromise
  );

  expect(result._tag).toBe("Failure");
  expect(invalidated).toEqual([
    [workspaceCacheTags.reservations, workspaceCacheTags.reservationRecords],
  ]);
});

test("two concurrent same-commit preview contexts remain isolated across Effect fibers and nested web handlers", async () => {
  const runtimes = [
    runtimeFor(1878, "api"),
    runtimeFor(18780, "api"),
    runtimeFor(1878, "tasks-worker"),
    runtimeFor(18780, "tasks-worker"),
  ];
  expect(new Set(runtimes.map((r) => r.input.expected.commitSha)).size).toBe(1);
  const harnesses = runtimes.map((r) =>
    makePreviewHarness(`pr${r.input.expected.prNumber}-${r.input.role}`)
  );

  const fiberResults = await Effect.forEach(
    runtimes,
    (runtime, index) => {
      const h = harnesses[index];
      if (!h) throw new Error("missing harness");
      return Effect.gen(function* () {
        const dotypos = yield* DotyposService;
        const resources = yield* CalendarResourceConfig;
        const calendar = yield* GoogleCalendarService;
        const tables = yield* dotypos.getTables();
        yield* calendar.listEvents({
          calendarId: resources.salesCalendarId,
          from: plainDateStringSchema.make("2099-07-01"),
          to: plainDateStringSchema.make("2099-07-01"),
        });
        return {
          table: tables[0]?.name,
          salesCalendarId: resources.salesCalendarId,
        };
      }).pipe(
        Effect.provide(
          Layer.mergeAll(
            ContainerDotypos,
            ContainerCalendarResources,
            ContainerCheckoutGoogleCalendar
          ).pipe(
            Layer.provide(
              Layer.merge(
                providersFor(runtime, h),
                configured(settingsFor(runtime))
              )
            )
          )
        )
      );
    },
    { concurrency: "unbounded" }
  ).pipe(Effect.runPromise);

  runtimes.forEach((runtime, index) => {
    const label = `pr${runtime.input.expected.prNumber}-${runtime.input.role}`;
    expect(fiberResults[index]).toEqual({
      table: `Table ${label}`,
      salesCalendarId: salesCalendarIdSchema.make(`${label}-sales`),
    });
    expect(harnesses[index]?.calendarQueries).toEqual([
      `${label}:${label}-sales`,
    ]);
  });

  // Also verify two concurrent nested web handlers built via containerWebHandlerHost.
  const makeNestedHandler = async (
    runtime: Runtime,
    h: ReturnType<typeof makePreviewHarness>
  ) => {
    const host = await Effect.runPromise(
      containerWebHandlerHost.pipe(
        Effect.provide(
          Layer.merge(
            providersFor(runtime, h),
            configured(settingsFor(runtime))
          )
        )
      )
    );
    return toWebHandler(
      HttpRouter.add(
        "GET",
        "/",
        Effect.gen(function* () {
          const dotypos = yield* DotyposService;
          const resources = yield* CalendarResourceConfig;
          const tables = yield* dotypos.getTables();
          return HttpServerResponse.jsonUnsafe({
            table: tables[0]?.name,
            limitations: resources.workspaceLimitationsCalendarId,
          });
        }).pipe(
          Effect.provide(
            Layer.merge(ContainerDotypos, ContainerCalendarResources)
          ),
          Effect.orDie
        )
      ),
      { ...host, memoMap: Layer.makeMemoMapUnsafe() }
    );
  };

  const hA = makePreviewHarness("web-1878");
  const hB = makePreviewHarness("web-18780");
  const [handlerA, handlerB] = await Promise.all([
    makeNestedHandler(runtimeFor(1878, "api"), hA),
    makeNestedHandler(runtimeFor(18780, "api"), hB),
  ]);
  // Lazy construction: creating handlers must not build the preview providers.
  expect(hA.builds).toEqual({ dotypos: 0, calendarResources: 0, calendar: 0 });
  expect(hB.builds).toEqual({ dotypos: 0, calendarResources: 0, calendar: 0 });

  const [resA, resB] = await Promise.all([
    handlerA(new Request("https://workspace.example.test/")),
    handlerB(new Request("https://workspace.example.test/")),
  ]);
  expect(await resA.json()).toEqual({
    table: "Table web-1878",
    limitations: "web-1878-limitations",
  });
  expect(await resB.json()).toEqual({
    table: "Table web-18780",
    limitations: "web-18780-limitations",
  });
});

test("preserves lazy construction, MemoMap sharing within one build, and scoped release", async () => {
  const runtime = runtimeFor(1878, "api");
  const h = makePreviewHarness("memo");
  const providers = providersFor(runtime, h);
  const config = configured(settingsFor(runtime));

  // Creating the capability layer alone does not build any provider.
  expect(h.builds).toEqual({ dotypos: 0, calendarResources: 0, calendar: 0 });

  class ConsumerA extends Context.Service<ConsumerA, string>()(
    "test/ConsumerA"
  ) {}
  class ConsumerB extends Context.Service<ConsumerB, string>()(
    "test/ConsumerB"
  ) {}

  const graph = Layer.mergeAll(
    Layer.effect(
      ConsumerA,
      Effect.gen(function* () {
        const dotypos = yield* DotyposService;
        const calendar = yield* GoogleCalendarService;
        const tables = yield* dotypos.getTables();
        yield* calendar.listEvents({
          calendarId: workspaceLimitationsCalendarIdSchema.make("cal-a"),
          from: plainDateStringSchema.make("2099-07-01"),
          to: plainDateStringSchema.make("2099-07-01"),
        });
        return tables[0]?.name ?? "";
      })
    ).pipe(
      Layer.provide(Layer.merge(ContainerDotypos, ContainerGoogleCalendar))
    ),
    Layer.effect(
      ConsumerB,
      Effect.gen(function* () {
        const dotypos = yield* DotyposService;
        const calendar = yield* GoogleCalendarService;
        const tables = yield* dotypos.getTables();
        yield* calendar.listEvents({
          calendarId: workspaceLimitationsCalendarIdSchema.make("cal-b"),
          from: plainDateStringSchema.make("2099-07-01"),
          to: plainDateStringSchema.make("2099-07-01"),
        });
        return tables[0]?.name ?? "";
      })
    ).pipe(
      Layer.provide(
        Layer.merge(ContainerDotypos, ContainerCheckoutGoogleCalendar)
      )
    )
  );

  await Effect.scoped(
    Effect.gen(function* () {
      const memoMap = yield* Layer.makeMemoMap;
      const scope = yield* Effect.scope;
      const built = yield* Layer.buildWithMemoMap(graph, memoMap, scope);
      expect(Context.get(built, ConsumerA)).toBe("Table memo");
      expect(Context.get(built, ConsumerB)).toBe("Table memo");
      // Both consumers shared one Dotypos build and one Calendar build under memoMap.
      expect(h.builds).toEqual({
        dotypos: 1,
        calendarResources: 0,
        calendar: 1,
      });
      expect(h.releases).toEqual({
        dotypos: 0,
        calendarResources: 0,
        calendar: 0,
      });
    })
  ).pipe(Effect.provide(Layer.merge(providers, config)), Effect.runPromise);

  // Scoped finalizers ran once the scope closed.
  expect(h.releases).toEqual({ dotypos: 1, calendarResources: 0, calendar: 1 });
});

test("mismatched PR, role, deployment or runtime setting disables all providers before building them", async () => {
  const redeployed = () => {
    const runtime = runtimeFor(1878, "api");
    runtime.input.expected.deploymentId = "dpl_Redeployed1878";
    runtime.input.env.WORKSPACE_PREVIEW_DEPLOYMENT_ID = "dpl_Redeployed1878";
    return runtime;
  };

  const mismatchCases: readonly {
    readonly record: Runtime;
    readonly role: PreviewRole;
    readonly runtime: Runtime;
  }[] = [
    {
      record: runtimeFor(18780, "api"),
      role: "api",
      runtime: runtimeFor(1878, "api"),
    },
    {
      record: runtimeFor(1878, "api"),
      role: "api",
      runtime: runtimeFor(1878, "tasks-worker"),
    },
    {
      record: runtimeFor(1878, "api"),
      role: "tasks-worker",
      runtime: runtimeFor(1878, "api"),
    },
    {
      record: runtimeFor(1878, "scheduler-worker"),
      role: "scheduler-worker",
      runtime: runtimeFor(1878, "scheduler-worker"),
    },
    {
      record: runtimeFor(1878, "api"),
      role: "api",
      runtime: redeployed(),
    },
    {
      record: redeployed(),
      role: "api",
      runtime: runtimeFor(1878, "api"),
    },
  ];

  for (const { record, role, runtime } of mismatchCases) {
    const h = makePreviewHarness("mismatch");
    await expectDisabledAll(
      settingsFor(runtime),
      providersFor(record, h, role),
      h
    );
  }

  for (const role of ["API", "", " api", new String("api")]) {
    const runtime = runtimeFor(1878, "api");
    const h = makePreviewHarness("bad-role");
    await expectDisabledAll(
      settingsFor(runtime),
      untypedProviders({
        binding: bindingFor(runtime),
        role,
        dotypos: h.dotypos,
        calendarResources: h.calendarResources,
        calendar: h.calendar,
      }),
      h
    );
  }

  const runtime = runtimeFor(1878, "api");
  const declared = [
    "K_SERVICE",
    "K_REVISION",
    "WORKSPACE_SERVICE_ROLE",
    "WORKSPACE_DEPLOYMENT_STAGE",
    "WORKSPACE_PREVIEW_COMMIT_SHA",
    "WORKSPACE_PREVIEW_DEPLOYMENT_ID",
    "WORKSPACE_PREVIEW_BRANCH_TAG",
    "WORKSPACE_PREVIEW_NEON_BRANCH_ID",
    "WORKSPACE_PREVIEW_DATABASE_ENDPOINT",
    "WORKSPACE_PREVIEW_WORKER_ORIGIN",
    "DATABASE_URL",
  ];
  const variants: Settings[] = declared.flatMap((name) => [
    { [name]: undefined },
    { [name]: "" },
    {
      [name]:
        name === "DATABASE_URL"
          ? settingsFor(runtime)[name]?.replace("@ep-", "@ep-x")
          : `${settingsFor(runtime)[name]}x`,
    },
  ]);
  variants.push(
    { WORKSPACE_DEPLOYMENT_STAGE: "production" },
    { WORKSPACE_SERVICE_ROLE: "tasks-worker" },
    {
      DATABASE_URL:
        "postgresql://synthetic:synthetic@db.synthetic.supabase.co/postgres",
    },
    { DATABASE_URL: Redacted.value(runtimeFor(18780).input.databaseUrl) },
    { WORKSPACE_PREVIEW_WORKER_ORIGIN: runtime.resources.service_origins.api }
  );

  for (const variant of variants) {
    const h = makePreviewHarness("env-variant");
    await expectDisabledAll(
      { ...settingsFor(runtime), ...variant },
      providersFor(runtime, h),
      h
    );
  }
});

test("omitted or malformed preview dependencies disable providers with no ambient fallback", async () => {
  const runtime = runtimeFor(1878, "api");
  const valid = bindingFor(runtime);
  const h = makePreviewHarness("malformed");
  let reads = 0;
  const accessor = untypedProviders({
    binding: valid,
    role: "api",
    get dotypos() {
      reads++;
      return h.dotypos;
    },
  });
  expect(reads).toBe(0);
  await expectDisabledAll(settingsFor(runtime), accessor, h);
  const text = new TextDecoder().decode(valid);
  const ordinarySettings: Settings = {
    ...ordinaryProviderSettings,
    WORKSPACE_DEPLOYMENT_STAGE: "production",
  };

  const malformedBindings: unknown[] = [
    new Uint8Array(),
    valid.slice(0, -1),
    new TextEncoder().encode(` ${text}`),
    new TextEncoder().encode(text.replace('"schema"', '"Schema"')),
    Array.from(valid),
    text,
    undefined,
  ];

  const host = {
    binding: valid,
    role: "api",
    dotypos: h.dotypos,
    calendarResources: h.calendarResources,
    calendar: h.calendar,
  };
  const badLayers = [
    previewExternalProviders(undefined),
    untypedProviders(null),
    untypedProviders(Object.create(host)),
    ...malformedBindings.map((binding) =>
      untypedProviders({ ...host, binding })
    ),
    untypedProviders({ ...host, dotypos: {} }),
    untypedProviders({ ...host, calendarResources: "not-a-layer" }),
    untypedProviders({ ...host, calendar: null }),
    untypedProviders({ ...host, extra: true }),
    untypedProviders({ ...host, [Symbol("revision")]: true }),
    untypedProviders(
      Object.defineProperty({ ...host }, "role", { enumerable: false })
    ),
    untypedProviders(
      Object.defineProperty({ ...host }, "binding", {
        get() {
          reads++;
          throw new Error("synthetic getter");
        },
      })
    ),
    // Forged service objects fail closed.
    forgedProviders({}),
    forgedProviders({ resolve: () => Effect.succeed(h.dotypos) }),
    forgedProviders(undefined),
  ];

  for (const providers of badLayers) {
    for (const settings of [settingsFor(runtime), ordinarySettings]) {
      await expectDisabledAll(settings, providers, h);
    }
  }

  expect(reads).toBe(0);
  // Inherited provider fields cannot select a provider.
  const inheritedProvider = untypedProviders(
    Object.assign(
      Object.create({
        dotypos: h.dotypos,
        calendarResources: h.calendarResources,
        calendar: h.calendar,
      }),
      { binding: valid, role: "api" }
    )
  );
  await expectDisabledAll(settingsFor(runtime), inheritedProvider, h);

  // An inner previewExternalProviders(undefined) shadows an outer valid capability.
  const shadowed = await Effect.scoped(Layer.build(ContainerDotypos)).pipe(
    Effect.provide(
      Layer.mergeAll(
        providersFor(runtime, h),
        previewExternalProviders(undefined),
        configured(settingsFor(runtime))
      )
    ),
    Effect.result,
    Effect.runPromise
  );
  expect(shadowed).toMatchObject({
    _tag: "Failure",
    failure: disabledFailureFor("dotypos"),
  });
});

test("absent individual providers are explicitly disabled without ambient fallback while supplied ones work", async () => {
  const runtime = runtimeFor(1878, "api");
  const h = makePreviewHarness("partial");
  const settings = settingsFor(runtime);

  // Only dotypos supplied: calendarResources and calendar must be disabled.
  const onlyDotypos = previewExternalProviders({
    binding: bindingFor(runtime),
    role: "api",
    dotypos: h.dotypos,
  });
  const dotyposOk = await buildContainerLayer(
    ContainerDotypos,
    settings,
    onlyDotypos
  );
  expect(dotyposOk._tag).toBe("Success");
  for (const { layer, provider } of allContainerLayers.filter(
    (entry) => entry.provider !== "dotypos"
  )) {
    const disabled = await buildContainerLayer(layer, settings, onlyDotypos);
    expect(disabled).toMatchObject({
      _tag: "Failure",
      failure: disabledFailureFor(provider),
    });
  }

  // Only calendar supplied: dotypos and calendarResources must be disabled.
  const onlyCalendar = previewExternalProviders({
    binding: bindingFor(runtime),
    role: "api",
    calendar: h.calendar,
  });
  expect(
    (await buildContainerLayer(ContainerGoogleCalendar, settings, onlyCalendar))
      ._tag
  ).toBe("Success");
  expect(
    (
      await buildContainerLayer(
        ContainerCheckoutGoogleCalendar,
        settings,
        onlyCalendar
      )
    )._tag
  ).toBe("Success");
  expect(
    await buildContainerLayer(ContainerDotypos, settings, onlyCalendar)
  ).toMatchObject({
    _tag: "Failure",
    failure: disabledFailureFor("dotypos"),
  });
  expect(
    await buildContainerLayer(
      ContainerCalendarResources,
      settings,
      onlyCalendar
    )
  ).toMatchObject({
    _tag: "Failure",
    failure: disabledFailureFor("calendarResources"),
  });
});

test("a supplied layer missing its service or failing to build fails cleanly without leaking details", async () => {
  const runtime = runtimeFor(1878, "api");
  const settings = settingsFor(runtime);

  const wrongService = untypedProviders({
    binding: bindingFor(runtime),
    role: "api",
    dotypos: Layer.empty,
    calendarResources: Layer.empty,
    calendar: Layer.empty,
  });
  await expectDisabledAll(settings, wrongService);

  class SyntheticLayerFailure extends Data.TaggedError(
    "SyntheticLayerFailure"
  )<{
    readonly detail: string;
  }> {}

  const failingLayers = previewExternalProviders({
    binding: bindingFor(runtime),
    role: "api",
    dotypos: Layer.effect(
      DotyposService,
      Effect.fail(
        new SyntheticLayerFailure({ detail: "secret-dotypos-failure-payload" })
      )
    ),
    calendarResources: Layer.effect(
      CalendarResourceConfig,
      Effect.fail(
        new SyntheticLayerFailure({
          detail: "secret-calendar-resources-payload",
        })
      )
    ),
    calendar: Layer.effect(
      GoogleCalendarService,
      Effect.fail(
        new SyntheticLayerFailure({ detail: "secret-calendar-failure-payload" })
      )
    ),
  });
  for (const { layer, provider } of allContainerLayers) {
    const result = await buildContainerLayer(layer, settings, failingLayers);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: disabledFailureFor(provider),
    });
    const inspected = Bun.inspect(result, { depth: 10 });
    expect(inspected).not.toContain("secret-");
  }
});

test("supplied input and binding bytes are snapshotted once at layer creation", async () => {
  const runtime = runtimeFor(1878, "api");
  const h = makePreviewHarness("snap");
  const binding = bindingFor(runtime);
  const input = {
    binding,
    role: "api" as const,
    dotypos: h.dotypos,
    calendarResources: h.calendarResources,
    calendar: h.calendar,
  };
  const providers = previewExternalProviders(input);

  // Mutate after creation.
  binding.fill(0);
  Object.assign(input, {
    role: "tasks-worker",
    dotypos: DotyposServiceMock({}),
    calendar: GoogleCalendarServiceMock({}),
  });

  const tables = await Effect.flatMap(DotyposService, (d) =>
    d.getTables()
  ).pipe(
    Effect.provide(
      ContainerDotypos.pipe(
        Layer.provide(Layer.merge(providers, configured(settingsFor(runtime))))
      )
    ),
    Effect.runPromise
  );
  expect(tables.map((t) => t.name)).toEqual(["Table snap"]);
});

test("ContainerAvailabilityInventory reads verified preview providers and fails closed when disabled", async () => {
  const runtime = runtimeFor(1878, "api");
  const h = makePreviewHarness("inventory");
  const settings = settingsFor(runtime);

  const outcome = await Effect.gen(function* () {
    const inventory = yield* AdvisoryAvailabilityInventory;
    const tables = yield* inventory.tables;
    const limitations = yield* inventory.listLimitations({
      from: plainDateStringSchema.make("2099-07-01"),
      to: plainDateStringSchema.make("2099-07-01"),
    });
    return { tables, limitations };
  }).pipe(
    Effect.provide(
      ContainerAvailabilityInventory.pipe(
        Layer.provideMerge(
          Layer.merge(providersFor(runtime, h), configured(settings))
        )
      )
    ),
    Effect.runPromise
  );

  expect(outcome.tables.map((t) => t.name)).toEqual(["Table inventory"]);
  expect(outcome.limitations).toEqual([]);
  expect(h.calendarQueries).toEqual(["inventory:inventory-limitations"]);

  const disabled = await Effect.flatMap(
    AdvisoryAvailabilityInventory,
    (inventory) => inventory.tables
  ).pipe(
    Effect.provide(
      ContainerAvailabilityInventory.pipe(
        Layer.provideMerge(
          Layer.merge(previewExternalProviders(undefined), configured(settings))
        )
      )
    ),
    Effect.result,
    Effect.runPromise
  );
  expect(disabled).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "SharedSnapshotLoadFailure",
      service: "availability-inventory",
      operation: "getTables",
      cause: disabledFailureFor("dotypos"),
    },
  });
});

test("ordinary behavior stays identical when PreviewExternalProviders is absent", async () => {
  const resources = await CalendarResourceConfig.pipe(
    Effect.provide(
      ContainerCalendarResources.pipe(
        Layer.provide(configured(ordinaryProviderSettings))
      )
    ),
    Effect.runPromise
  );
  expect(resources).toEqual({
    workspaceLimitationsCalendarId: workspaceLimitationsCalendarIdSchema.make(
      "ordinary-limitations-calendar"
    ),
    salesCalendarId: salesCalendarIdSchema.make("ordinary-sales-calendar"),
  });

  // Missing ordinary config fails with ordinary SchemaError-backed ConfigError,
  // not the preview-disabled SourceError.
  const emptyConfig = configured({});
  for (const { layer } of allContainerLayers) {
    const exit = await Effect.runPromiseExit(
      Effect.scoped(Layer.build(layer)).pipe(Effect.provide(emptyConfig))
    );
    expect(Exit.isFailure(exit)).toBe(true);
    const inspected = Bun.inspect(exit, { depth: 6 });
    expect(inspected).toContain("ConfigError");
    expect(inspected).not.toContain("Preview external provider");
  }
});
