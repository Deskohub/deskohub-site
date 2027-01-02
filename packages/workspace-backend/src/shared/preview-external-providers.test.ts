import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposService,
  DotyposTableIdSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { GoogleCalendarService } from "@deskohub/google-calendar";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import { testEmailAddress } from "@deskohub/test-email";
import type { PreviewRole } from "@deskohub/workspace-cloud-run/preview-generation";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import { Context, Data, Effect, Exit, Layer, Option, Redacted } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { AdvisoryAvailabilityInventory } from "../features/reservation/backend/availability-inventory";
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
  previewCheckoutPaymentProvider,
  previewExternalLayers,
  previewExternalProviders,
  previewPaymentFinalizationProvider,
} from "./preview-external-providers";
import { makePreviewHarness } from "./preview-external-providers.test-utils";
import {
  bindingFor,
  configured,
  type Runtime,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "./preview-runtime.test-utils";
import { toWebHandler } from "./web-handler";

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

const disabledFailureFor = (
  provider:
    | PreviewExternalProviderName
    | "checkoutPayment"
    | "paymentFinalization"
) => ({
  _tag: "ConfigError",
  cause: {
    _tag: "SourceError",
    message: `Preview external provider "${provider}" is disabled for this runtime.`,
  },
});

const settingsFor = (runtime: Runtime): Settings => ({
  ...ordinaryProviderSettings,
  ...runtimeSettingsFor(runtime),
});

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
    // The full admin API selects its providers when the router builds.
    // Customer checkout also resolves providers while serving a request.
    const api = Effect.gen(function* () {
      const calendar = yield* CalendarResourceConfig;
      return HttpRouter.add(
        "GET",
        "/",
        Effect.gen(function* () {
          const dotypos = yield* DotyposService;
          const resources = yield* CalendarResourceConfig;
          const tables = yield* dotypos.getTables();
          return HttpServerResponse.jsonUnsafe({
            configuredSales: calendar.salesCalendarId,
            table: tables[0]?.name,
            limitations: resources.workspaceLimitationsCalendarId,
          });
        }).pipe(
          Effect.provide(
            Layer.merge(ContainerDotypos, ContainerCalendarResources)
          ),
          Effect.orDie
        )
      );
    });
    return toWebHandler(
      Layer.unwrap(api).pipe(Layer.provide(ContainerCalendarResources)),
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
    configuredSales: "web-1878-sales",
    table: "Table web-1878",
    limitations: "web-1878-limitations",
  });
  expect(await resB.json()).toEqual({
    configuredSales: "web-18780-sales",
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
    checkoutPayment: "mock" as const,
  };
  const providers = previewExternalProviders(input);

  // Mutate after creation.
  binding.fill(0);
  Object.assign(input, {
    role: "tasks-worker",
    dotypos: DotyposServiceMock({}),
    calendar: GoogleCalendarServiceMock({}),
    checkoutPayment: "nexi",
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
  expect(
    await resolveCheckoutPayment(settingsFor(runtime), providers)
  ).toMatchObject({
    _tag: "Success",
    success: Option.some("mock"),
  });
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

const resolveCheckoutPayment = (
  settings: Settings,
  providers: Layer.Layer<PreviewExternalProviders> | undefined
) =>
  previewCheckoutPaymentProvider.pipe(
    Effect.provide(Layer.merge(providers ?? Layer.empty, configured(settings))),
    Effect.result,
    Effect.runPromise
  );

const resolvePaymentFinalization = (
  settings: Settings,
  providers: Layer.Layer<PreviewExternalProviders>
) =>
  previewPaymentFinalizationProvider.pipe(
    Effect.provide(Layer.merge(providers, configured(settings))),
    Effect.result,
    Effect.runPromise
  );

const resolvePaymentFinalizationWithoutCapability = (settings: Settings) =>
  Reflect.apply(Effect.runPromise, undefined, [
    Effect.result(
      Effect.provide(previewPaymentFinalizationProvider, configured(settings))
    ),
  ]);

test("previewCheckoutPaymentProvider permits mock only for a verified api host with explicit checkoutPayment: mock", async () => {
  const runtime = runtimeFor(1878, "api");
  const h = makePreviewHarness("checkout-api");
  const settings = settingsFor(runtime);

  expect(
    previewExternalLayers({ checkoutPayment: "mock" }, "tasks-worker")
  ).toBeUndefined();
  expect(previewExternalLayers({ checkoutPayment: "mock" }, "api")).toEqual({
    checkoutPayment: "mock",
  });

  const enabled = await resolveCheckoutPayment(
    settings,
    previewExternalProviders({
      binding: bindingFor(runtime),
      role: "api",
      dotypos: h.dotypos,
      checkoutPayment: "mock",
    })
  );
  expect(enabled).toMatchObject({
    _tag: "Success",
    success: Option.some("mock"),
  });

  // Without PreviewExternalProviders, returns Option.none() (ordinary default).
  for (const ordinarySettings of [
    ordinaryProviderSettings,
    settings,
    { ...ordinaryProviderSettings, WORKSPACE_DEPLOYMENT_STAGE: "production" },
    {},
  ]) {
    expect(
      await resolveCheckoutPayment(ordinarySettings, undefined)
    ).toMatchObject({
      _tag: "Success",
      success: Option.none(),
    });
  }
});

test("previewCheckoutPaymentProvider fails closed when omitted, on workers, on runtime mismatch, or on invalid/forged input", async () => {
  const apiRuntime = runtimeFor(1878, "api");
  const workerRuntime = runtimeFor(1878, "tasks-worker");
  const h = makePreviewHarness("checkout-refused");

  const disabled = {
    _tag: "Failure",
    failure: disabledFailureFor("checkoutPayment"),
  };
  // Omitting payment support leaves the host's other providers available.
  for (const runtime of [apiRuntime, workerRuntime]) {
    const providers = providersFor(runtime, h);
    const settings = settingsFor(runtime);
    expect(
      (await buildContainerLayer(ContainerDotypos, settings, providers))._tag
    ).toBe("Success");
    expect(await resolveCheckoutPayment(settings, providers)).toMatchObject(
      disabled
    );
  }

  // tasks-worker supplied checkoutPayment: "mock" fails closed completely (workers never receive this capability).
  const workerWithCheckout = untypedProviders({
    binding: bindingFor(workerRuntime),
    role: "tasks-worker",
    dotypos: h.dotypos,
    calendarResources: h.calendarResources,
    calendar: h.calendar,
    checkoutPayment: "mock",
  });
  expect(
    await resolveCheckoutPayment(settingsFor(workerRuntime), workerWithCheckout)
  ).toMatchObject(disabled);
  await expectDisabledAll(settingsFor(workerRuntime), workerWithCheckout);

  // scheduler-worker with checkoutPayment: "mock" fails closed.
  const schedulerRuntime = runtimeFor(1878, "scheduler-worker");
  expect(
    await resolveCheckoutPayment(
      settingsFor(schedulerRuntime),
      untypedProviders({
        binding: bindingFor(schedulerRuntime),
        role: "scheduler-worker",
        checkoutPayment: "mock",
      })
    )
  ).toMatchObject(disabled);

  // api-bound checkoutPayment: "mock" evaluated against wrong PR, wrong role env, redeployed deployment, or wrong DB fails closed.
  const redeployed = runtimeFor(1878, "api");
  redeployed.input.expected.deploymentId = "dpl_Redeployed1878";
  redeployed.input.env.WORKSPACE_PREVIEW_DEPLOYMENT_ID = "dpl_Redeployed1878";
  const validApiCheckout = previewExternalProviders({
    binding: bindingFor(apiRuntime),
    role: "api",
    checkoutPayment: "mock",
  });
  for (const mismatched of [
    settingsFor(runtimeFor(18780, "api")),
    settingsFor(workerRuntime),
    settingsFor(redeployed),
    {
      ...settingsFor(apiRuntime),
      WORKSPACE_DEPLOYMENT_STAGE: "production",
    },
    {
      ...settingsFor(apiRuntime),
      DATABASE_URL: Redacted.value(runtimeFor(18780, "api").input.databaseUrl),
    },
    {
      ...settingsFor(apiRuntime),
      WORKSPACE_PREVIEW_DEPLOYMENT_ID: undefined,
    },
  ]) {
    const result = await resolveCheckoutPayment(mismatched, validApiCheckout);
    expect(result).toMatchObject(disabled);
    const output = Bun.inspect(result, { depth: 10 });
    expect(output).not.toContain("synthetic:synthetic");
  }

  // Non-literal, getter, inherited, non-enumerable, forged, and shadowed inputs fail closed.
  let getterReads = 0;
  const getterObj = Object.defineProperty(
    { binding: bindingFor(apiRuntime), role: "api" },
    "checkoutPayment",
    {
      enumerable: true,
      get() {
        getterReads++;
        return "mock";
      },
    }
  );
  const badValues: unknown[] = [
    "nexi",
    "fallback",
    "MOCK",
    " mock",
    "",
    new String("mock"),
    true,
    false,
    null,
    undefined,
    {},
    Layer.empty,
  ];
  for (const bad of badValues) {
    expect(
      Reflect.apply(previewExternalLayers, undefined, [
        { checkoutPayment: bad },
      ])
    ).toBeUndefined();
    expect(
      await resolveCheckoutPayment(
        settingsFor(apiRuntime),
        untypedProviders({
          binding: bindingFor(apiRuntime),
          role: "api",
          checkoutPayment: bad,
        })
      )
    ).toMatchObject(disabled);
  }

  const badProviders = [
    untypedProviders(getterObj),
    untypedProviders(
      Object.assign(Object.create({ checkoutPayment: "mock" }), {
        binding: bindingFor(apiRuntime),
        role: "api",
      })
    ),
    untypedProviders(
      Object.defineProperty(
        { binding: bindingFor(apiRuntime), role: "api" },
        "checkoutPayment",
        { value: "mock", enumerable: false }
      )
    ),
    previewExternalProviders(undefined),
    forgedProviders({}),
    forgedProviders({ resolveCheckoutPayment: () => Effect.succeed("mock") }),
  ];
  for (const providers of badProviders) {
    expect(
      await resolveCheckoutPayment(settingsFor(apiRuntime), providers)
    ).toMatchObject(disabled);
  }
  expect(getterReads).toBe(0);

  // Inner previewExternalProviders(undefined) shadows outer valid api checkoutPayment.
  const shadowed = await previewCheckoutPaymentProvider.pipe(
    Effect.provide(
      Layer.mergeAll(
        validApiCheckout,
        previewExternalProviders(undefined),
        configured(settingsFor(apiRuntime))
      )
    ),
    Effect.result,
    Effect.runPromise
  );
  expect(shadowed).toMatchObject(disabled);
});

test("previewPaymentFinalizationProvider permits mock only for a verified tasks-worker host with explicit paymentFinalization: mock", async () => {
  const workerRuntime = runtimeFor(1878, "tasks-worker");
  const h = makePreviewHarness("finalization-worker");
  const settings = settingsFor(workerRuntime);

  expect(
    previewExternalLayers({ paymentFinalization: "mock" }, "api")
  ).toBeUndefined();
  expect(
    previewExternalLayers(
      { checkoutPayment: "mock", paymentFinalization: "mock" },
      "api"
    )
  ).toBeUndefined();
  expect(
    previewExternalLayers(
      { checkoutPayment: "mock", paymentFinalization: "mock" },
      "tasks-worker"
    )
  ).toBeUndefined();
  expect(
    previewExternalLayers({ paymentFinalization: "mock" }, "tasks-worker")
  ).toEqual({
    paymentFinalization: "mock",
  });

  const binding = bindingFor(workerRuntime);
  const input = {
    binding,
    role: "tasks-worker" as const,
    dotypos: h.dotypos,
    paymentFinalization: "mock" as const,
  };
  const workerProviders = previewExternalProviders(input);

  // Mutate after creation to confirm snapshotting.
  binding.fill(0);
  Object.assign(input, {
    role: "api",
    paymentFinalization: "nexi",
  });

  expect(
    await resolvePaymentFinalization(settings, workerProviders)
  ).toMatchObject({
    _tag: "Success",
    success: "mock",
  });
  // Other supplied worker providers stay active while checkoutPayment remains disabled.
  expect(
    (await buildContainerLayer(ContainerDotypos, settings, workerProviders))
      ._tag
  ).toBe("Success");
  expect(await resolveCheckoutPayment(settings, workerProviders)).toMatchObject(
    {
      _tag: "Failure",
      failure: disabledFailureFor("checkoutPayment"),
    }
  );
});

test("previewPaymentFinalizationProvider fails closed when missing, omitted, on api or scheduler, on runtime mismatch, or on invalid/forged input", async () => {
  const apiRuntime = runtimeFor(1878, "api");
  const workerRuntime = runtimeFor(1878, "tasks-worker");
  const schedulerRuntime = runtimeFor(1878, "scheduler-worker");
  const h = makePreviewHarness("finalization-refused");

  const disabled = {
    _tag: "Failure",
    failure: disabledFailureFor("paymentFinalization"),
  };

  // Absent PreviewExternalProviders fails closed without ordinary fallback.
  for (const ordinarySettings of [
    ordinaryProviderSettings,
    settingsFor(workerRuntime),
    { ...ordinaryProviderSettings, WORKSPACE_DEPLOYMENT_STAGE: "production" },
    {},
  ]) {
    expect(
      await resolvePaymentFinalizationWithoutCapability(ordinarySettings)
    ).toMatchObject(disabled);
  }

  // Omitting paymentFinalization leaves the worker's other providers available.
  const workerWithoutFinalization = providersFor(workerRuntime, h);
  expect(
    (
      await buildContainerLayer(
        ContainerDotypos,
        settingsFor(workerRuntime),
        workerWithoutFinalization
      )
    )._tag
  ).toBe("Success");
  expect(
    await resolvePaymentFinalization(
      settingsFor(workerRuntime),
      workerWithoutFinalization
    )
  ).toMatchObject(disabled);

  // api with checkoutPayment: "mock" cannot use paymentFinalization.
  const apiCheckoutOnly = previewExternalProviders({
    binding: bindingFor(apiRuntime),
    role: "api",
    dotypos: h.dotypos,
    checkoutPayment: "mock",
  });
  expect(
    await resolvePaymentFinalization(settingsFor(apiRuntime), apiCheckoutOnly)
  ).toMatchObject(disabled);

  // api supplied paymentFinalization: "mock" fails closed completely.
  const apiWithFinalization = untypedProviders({
    binding: bindingFor(apiRuntime),
    role: "api",
    dotypos: h.dotypos,
    calendarResources: h.calendarResources,
    calendar: h.calendar,
    paymentFinalization: "mock",
  });
  expect(
    await resolvePaymentFinalization(
      settingsFor(apiRuntime),
      apiWithFinalization
    )
  ).toMatchObject(disabled);
  await expectDisabledAll(settingsFor(apiRuntime), apiWithFinalization);

  // tasks-worker supplied both checkoutPayment and paymentFinalization fails closed completely.
  const workerWithBoth = untypedProviders({
    binding: bindingFor(workerRuntime),
    role: "tasks-worker",
    dotypos: h.dotypos,
    calendarResources: h.calendarResources,
    calendar: h.calendar,
    checkoutPayment: "mock",
    paymentFinalization: "mock",
  });
  expect(
    await resolvePaymentFinalization(settingsFor(workerRuntime), workerWithBoth)
  ).toMatchObject(disabled);
  await expectDisabledAll(settingsFor(workerRuntime), workerWithBoth);

  // scheduler-worker with paymentFinalization: "mock" fails closed.
  expect(
    await resolvePaymentFinalization(
      settingsFor(schedulerRuntime),
      untypedProviders({
        binding: bindingFor(schedulerRuntime),
        role: "scheduler-worker",
        paymentFinalization: "mock",
      })
    )
  ).toMatchObject(disabled);

  // Worker-bound paymentFinalization: "mock" against mismatched runtime fails closed.
  const redeployed = runtimeFor(1878, "tasks-worker");
  redeployed.input.expected.deploymentId = "dpl_Redeployed1878";
  redeployed.input.env.WORKSPACE_PREVIEW_DEPLOYMENT_ID = "dpl_Redeployed1878";
  const validWorkerFinalization = previewExternalProviders({
    binding: bindingFor(workerRuntime),
    role: "tasks-worker",
    paymentFinalization: "mock",
  });
  for (const mismatched of [
    settingsFor(runtimeFor(18780, "tasks-worker")),
    settingsFor(apiRuntime),
    settingsFor(redeployed),
    {
      ...settingsFor(workerRuntime),
      WORKSPACE_DEPLOYMENT_STAGE: "production",
    },
    {
      ...settingsFor(workerRuntime),
      WORKSPACE_DEPLOYMENT_STAGE: "sandbox",
    },
    {
      ...settingsFor(workerRuntime),
      DATABASE_URL: Redacted.value(
        runtimeFor(18780, "tasks-worker").input.databaseUrl
      ),
    },
    {
      ...settingsFor(workerRuntime),
      WORKSPACE_PREVIEW_DEPLOYMENT_ID: undefined,
    },
  ]) {
    const result = await resolvePaymentFinalization(
      mismatched,
      validWorkerFinalization
    );
    expect(result).toMatchObject(disabled);
    const output = Bun.inspect(result, { depth: 10 });
    expect(output).not.toContain("synthetic:synthetic");
  }

  // Non-literal, getter, inherited, non-enumerable, forged, and shadowed inputs fail closed.
  let getterReads = 0;
  const getterObj = Object.defineProperty(
    { binding: bindingFor(workerRuntime), role: "tasks-worker" },
    "paymentFinalization",
    {
      enumerable: true,
      get() {
        getterReads++;
        return "mock";
      },
    }
  );
  const badValues: unknown[] = [
    "nexi",
    "fallback",
    "MOCK",
    " mock",
    "",
    new String("mock"),
    true,
    false,
    null,
    undefined,
    {},
    Layer.empty,
  ];
  for (const bad of badValues) {
    expect(
      Reflect.apply(previewExternalLayers, undefined, [
        { paymentFinalization: bad },
        "tasks-worker",
      ])
    ).toBeUndefined();
    expect(
      await resolvePaymentFinalization(
        settingsFor(workerRuntime),
        untypedProviders({
          binding: bindingFor(workerRuntime),
          role: "tasks-worker",
          paymentFinalization: bad,
        })
      )
    ).toMatchObject(disabled);
  }

  const badProviders = [
    untypedProviders(getterObj),
    untypedProviders(
      Object.assign(Object.create({ paymentFinalization: "mock" }), {
        binding: bindingFor(workerRuntime),
        role: "tasks-worker",
      })
    ),
    untypedProviders(
      Object.defineProperty(
        { binding: bindingFor(workerRuntime), role: "tasks-worker" },
        "paymentFinalization",
        { value: "mock", enumerable: false }
      )
    ),
    previewExternalProviders(undefined),
    forgedProviders({}),
    forgedProviders({
      resolvePaymentFinalization: () => Effect.succeed("mock"),
    }),
  ];
  for (const providers of badProviders) {
    expect(
      await resolvePaymentFinalization(settingsFor(workerRuntime), providers)
    ).toMatchObject(disabled);
  }
  expect(getterReads).toBe(0);

  // Inner previewExternalProviders(undefined) shadows outer valid worker finalization.
  const shadowed = await previewPaymentFinalizationProvider.pipe(
    Effect.provide(
      Layer.mergeAll(
        validWorkerFinalization,
        previewExternalProviders(undefined),
        configured(settingsFor(workerRuntime))
      )
    ),
    Effect.result,
    Effect.runPromise
  );
  expect(shadowed).toMatchObject(disabled);
});

test("concurrent fibers preserve each host's payment selection", async () => {
  const api = runtimeFor(1878, "api");
  const sibling = runtimeFor(18780, "api");
  const worker = runtimeFor(1878, "tasks-worker");
  const siblingWorker = runtimeFor(18780, "tasks-worker");
  const activeApi = Layer.merge(
    previewExternalProviders({
      binding: bindingFor(api),
      role: "api",
      checkoutPayment: "mock",
    }),
    configured(settingsFor(api))
  );
  const activeWorker = Layer.merge(
    previewExternalProviders({
      binding: bindingFor(worker),
      role: "tasks-worker",
      paymentFinalization: "mock",
    }),
    configured(settingsFor(worker))
  );
  const withoutPayments = (runtime: Runtime, role: "api" | "tasks-worker") =>
    Layer.merge(
      previewExternalProviders({ binding: bindingFor(runtime), role }),
      configured(settingsFor(runtime))
    );

  const checkoutResults = await Effect.forEach(
    [
      activeApi,
      withoutPayments(sibling, "api"),
      activeWorker,
      withoutPayments(worker, "tasks-worker"),
      configured(ordinaryProviderSettings),
    ],
    (host) =>
      previewCheckoutPaymentProvider.pipe(Effect.provide(host), Effect.result),
    { concurrency: "unbounded" }
  ).pipe(Effect.runPromise);
  const checkoutRefused = {
    _tag: "Failure",
    failure: disabledFailureFor("checkoutPayment"),
  };
  expect(checkoutResults).toMatchObject([
    { _tag: "Success", success: Option.some("mock") },
    checkoutRefused,
    checkoutRefused,
    checkoutRefused,
    { _tag: "Success", success: Option.none() },
  ]);

  const finalizationResults = await Effect.forEach(
    [
      activeWorker,
      withoutPayments(siblingWorker, "tasks-worker"),
      activeApi,
      withoutPayments(sibling, "api"),
    ],
    (host) =>
      previewPaymentFinalizationProvider.pipe(
        Effect.provide(host),
        Effect.result
      ),
    { concurrency: "unbounded" }
  ).pipe(Effect.runPromise);
  const finalizationRefused = {
    _tag: "Failure",
    failure: disabledFailureFor("paymentFinalization"),
  };
  expect(finalizationResults).toMatchObject([
    { _tag: "Success", success: "mock" },
    finalizationRefused,
    finalizationRefused,
    finalizationRefused,
  ]);
});
