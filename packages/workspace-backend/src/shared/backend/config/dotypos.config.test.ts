import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposRuntimeConfig,
  DotyposService,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { dotyposApiTimeoutDefaultMilliseconds } from "@deskohub/dotypos/api-timeout";
import { workspaceCacheTags } from "@deskohub/workspace-rpc/cache-tags";
import { ConfigProvider, Context, Effect, Exit, Layer } from "effect";
import { CacheInvalidation } from "../../cache-invalidation";
import { ContainerDotypos } from "../../container-dotypos";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "../../preview-external-providers";
import { makePreviewHarness } from "../../preview-external-providers.test-utils";
import {
  bindingFor,
  configured,
  observingConfig,
  type Runtime,
  runtimeFor,
  runtimeSettingsFor,
  withAmbientEnv,
} from "../../preview-runtime.test-utils";
import {
  PreviewTaskPublication,
  previewTaskPublication,
} from "../queue/preview-task-publication";
import {
  WorkspaceDotyposLayer,
  WorkspaceDotyposRuntimeConfigLayer,
} from "./dotypos.config";
import {
  disabledDotyposFailure,
  dotyposEnvironment,
} from "./dotypos.config.test-utils";

const forgedUndefinedPreviewProviders =
  (): Layer.Layer<PreviewExternalProviders> =>
    Reflect.apply(Layer.succeed, undefined, [
      PreviewExternalProviders,
      undefined,
    ]);

const untypedTaskPublication = (
  ...args: unknown[]
): Layer.Layer<PreviewTaskPublication> =>
  Reflect.apply(previewTaskPublication, undefined, args);

const forgedTaskPublication = (
  ...service: unknown[]
): Layer.Layer<PreviewTaskPublication> =>
  Reflect.apply(Layer.succeed, undefined, [PreviewTaskPublication, ...service]);

const validTaskPublicationFor = (
  runtime: Runtime,
  role: "api" | "tasks-worker"
): Layer.Layer<PreviewTaskPublication> =>
  previewTaskPublication({
    binding: bindingFor(runtime),
    role,
    access: {
      get: Effect.die("unexpected publication"),
      invalidate: () => Effect.die("unexpected invalidation"),
    },
    transport: Object.assign(
      () => Promise.reject(new Error("transport must stay unused")),
      { preconnect: globalThis.fetch.preconnect }
    ),
  });

const withEnvironment = (env: Record<string, string>) =>
  Effect.provideService(
    ConfigProvider.ConfigProvider,
    ConfigProvider.fromEnv({ env })
  );

const readRuntimeConfig = (env: Record<string, string>) =>
  Effect.runPromiseExit(
    Effect.service(DotyposRuntimeConfig).pipe(
      Effect.provide(WorkspaceDotyposRuntimeConfigLayer),
      withEnvironment(env)
    )
  );

const resolveOrdinaryDotypos = () =>
  Effect.runPromise(
    Effect.service(DotyposService).pipe(
      Effect.provide(WorkspaceDotyposLayer),
      withEnvironment(dotyposEnvironment)
    )
  );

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
  const calls = globalFetch.mock.calls.length;
  globalFetch.mockRestore();
  expect(calls).toBe(0);
});

test("separate requests share one process-wide Dotypos adapter and its token cache", async () => {
  const first = await resolveOrdinaryDotypos();
  const second = await resolveOrdinaryDotypos();

  expect(second).toBe(first);
});

test("an empty API timeout falls back to the default", async () => {
  const exit = await readRuntimeConfig({
    ...dotyposEnvironment,
    DOTYPOS_API_TIMEOUT: "",
  });

  expect(Exit.isSuccess(exit) && exit.value.apiTimeout).toBe(
    dotyposApiTimeoutDefaultMilliseconds
  );
});

test("a configured API timeout must be a positive integer", async () => {
  expect(
    Exit.isFailure(
      await readRuntimeConfig({
        ...dotyposEnvironment,
        DOTYPOS_API_TIMEOUT: "1.5",
      })
    )
  ).toBe(true);
});

test("a missing Dotypos variable fails the configuration", async () => {
  const { DOTYPOS_REFRESH_TOKEN: _, ...withoutToken } = dotyposEnvironment;

  expect(Exit.isFailure(await readRuntimeConfig(withoutToken))).toBe(true);
});

test("installed hosts share one booking adapter within each preview and keep the ordinary cache separate", async () => {
  const ordinary = await resolveOrdinaryDotypos();
  const runPreviewHost = async (
    prNumber: number,
    ambient: Record<string, string>
  ) => {
    const runtime = runtimeFor(prNumber);
    const label = `pr${prNumber}`;
    const preview = makePreviewHarness(label);
    const invalidated: string[][] = [];
    const hostLayer = Layer.mergeAll(
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
        dotypos: preview.dotypos,
      }),
      configured({ ...ambient, ...runtimeSettingsFor(runtime) }),
      Layer.succeed(CacheInvalidation, {
        invalidate: (tags) =>
          Effect.sync(() => {
            invalidated.push([...tags]);
          }),
      })
    );
    const tables = await Effect.scoped(
      Effect.gen(function* () {
        const memoMap = yield* Layer.makeMemoMap;
        const scope = yield* Effect.scope;
        const workspace = yield* Layer.buildWithMemoMap(
          WorkspaceDotyposLayer,
          memoMap,
          scope
        );
        const container = yield* Layer.buildWithMemoMap(
          ContainerDotypos,
          memoMap,
          scope
        );
        const dotypos = Context.get(workspace, DotyposService);
        expect(dotypos).not.toBe(ordinary);
        expect(dotypos).toBe(Context.get(container, DotyposService));
        expect(preview.builds.dotypos).toBe(1);
        const tables = yield* dotypos.getTables();
        yield* dotypos.createReservation({
          customerId: DotyposCustomerIdSchema.make("cust-1"),
          tableId: DotyposTableIdSchema.make(`table-${label}`),
          seats: 2,
          startDate: new Date("2099-07-01T08:00:00Z"),
          endDate: new Date("2099-07-01T10:00:00Z"),
          status: "NEW",
        });
        return tables.map((table) => table.name);
      })
    ).pipe(Effect.provide(hostLayer), Effect.runPromise);
    expect(tables).toEqual([`Table ${label}`]);
    expect(invalidated).toEqual([
      [workspaceCacheTags.reservations, workspaceCacheTags.reservationRecords],
    ]);
  };
  await Promise.all([
    runPreviewHost(1878, {}),
    runPreviewHost(18780, dotyposEnvironment),
  ]);
  await Promise.all([
    runPreviewHost(1878, dotyposEnvironment),
    runPreviewHost(18780, {}),
  ]);
  expect(await resolveOrdinaryDotypos()).toBe(ordinary);
});

test("refuses invalid or omitted preview Dotypos providers even after the ordinary cache is warm", async () => {
  const ordinaryBefore = await resolveOrdinaryDotypos();
  const pr1878 = runtimeFor(1878, "api");
  const pr18780 = runtimeFor(18780, "api");
  const mismatchedSynthetic = makePreviewHarness("mismatched");

  const refusingCases: readonly Layer.Layer<PreviewExternalProviders>[] = [
    previewExternalProviders({
      binding: bindingFor(pr1878),
      role: "api",
    }),
    previewExternalProviders(undefined),
    previewExternalProviders({
      binding: bindingFor(pr18780),
      role: "api",
      dotypos: mismatchedSynthetic.dotypos,
    }),
    forgedUndefinedPreviewProviders(),
  ];

  for (const providers of refusingCases) {
    const result = await Effect.service(DotyposService).pipe(
      Effect.provide(
        WorkspaceDotyposLayer.pipe(
          Layer.provide(
            Layer.merge(
              providers,
              configured({
                ...dotyposEnvironment,
                ...runtimeSettingsFor(pr1878),
              })
            )
          )
        )
      ),
      Effect.result,
      Effect.runPromise
    );

    expect(result).toMatchObject({
      _tag: "Failure",
      failure: disabledDotyposFailure,
    });
  }

  expect(mismatchedSynthetic.builds.dotypos).toBe(0);
  expect(await resolveOrdinaryDotypos()).toBe(ordinaryBefore);
});

test("refuses PreviewTaskPublication-only hosts even when malformed, undefined, or after the ordinary cache is warm", async () => {
  const ordinaryBefore = await resolveOrdinaryDotypos();
  const pr1878 = runtimeFor(1878, "api");
  const worker1878 = runtimeFor(1878, "tasks-worker");
  const settings = {
    ...dotyposEnvironment,
    ...runtimeSettingsFor(pr1878),
  };

  const publicationOnlyCases: readonly Layer.Layer<PreviewTaskPublication>[] = [
    validTaskPublicationFor(pr1878, "api"),
    validTaskPublicationFor(worker1878, "tasks-worker"),
    previewTaskPublication(undefined),
    untypedTaskPublication({ binding: bindingFor(pr1878), role: "api" }),
    forgedTaskPublication({}),
    forgedTaskPublication(undefined),
  ];

  await withAmbientEnv(settings, async () => {
    for (const publication of publicationOnlyCases) {
      const observed = observingConfig(settings);
      const providedResult = await Effect.service(DotyposService).pipe(
        Effect.provide(
          WorkspaceDotyposLayer.pipe(
            Layer.provide(Layer.merge(publication, observed.layer))
          )
        ),
        Effect.result,
        Effect.runPromise
      );

      expect(providedResult).toMatchObject({
        _tag: "Failure",
        failure: disabledDotyposFailure,
      });
      expect(
        [...observed.observedConfigKeys].filter((key) =>
          key.startsWith("DOTYPOS_")
        )
      ).toEqual([]);

      const ambientResult = await Effect.scoped(
        Layer.build(WorkspaceDotyposLayer)
      ).pipe(Effect.provide(publication), Effect.result, Effect.runPromise);

      expect(ambientResult).toMatchObject({
        _tag: "Failure",
        failure: disabledDotyposFailure,
      });
    }
  });

  expect(await resolveOrdinaryDotypos()).toBe(ordinaryBefore);
});

test("installed hosts marked by both preview services delegate to ContainerDotypos and fail closed without validated providers", async () => {
  const ordinary = await resolveOrdinaryDotypos();
  const pr1878 = runtimeFor(1878, "api");
  const settings = {
    ...dotyposEnvironment,
    ...runtimeSettingsFor(pr1878),
  };
  const preview = makePreviewHarness("paired");
  const invalidated: string[][] = [];
  const hostLayer = Layer.mergeAll(
    previewExternalProviders({
      binding: bindingFor(pr1878),
      role: "api",
      dotypos: preview.dotypos,
    }),
    validTaskPublicationFor(pr1878, "api"),
    configured(settings),
    Layer.succeed(CacheInvalidation, {
      invalidate: (tags) =>
        Effect.sync(() => {
          invalidated.push([...tags]);
        }),
    })
  );

  const tables = await Effect.scoped(
    Effect.gen(function* () {
      const memoMap = yield* Layer.makeMemoMap;
      const scope = yield* Effect.scope;
      const workspace = yield* Layer.buildWithMemoMap(
        WorkspaceDotyposLayer,
        memoMap,
        scope
      );
      const container = yield* Layer.buildWithMemoMap(
        ContainerDotypos,
        memoMap,
        scope
      );
      const dotypos = Context.get(workspace, DotyposService);
      expect(dotypos).not.toBe(ordinary);
      expect(dotypos).toBe(Context.get(container, DotyposService));
      expect(preview.builds.dotypos).toBe(1);
      const loaded = yield* dotypos.getTables();
      yield* dotypos.createReservation({
        customerId: DotyposCustomerIdSchema.make("cust-1"),
        tableId: DotyposTableIdSchema.make("table-paired"),
        seats: 2,
        startDate: new Date("2099-07-01T08:00:00Z"),
        endDate: new Date("2099-07-01T10:00:00Z"),
        status: "NEW",
      });
      return loaded.map((table) => table.name);
    })
  ).pipe(Effect.provide(hostLayer), Effect.runPromise);

  expect(tables).toEqual(["Table paired"]);
  expect(invalidated).toEqual([
    [workspaceCacheTags.reservations, workspaceCacheTags.reservationRecords],
  ]);

  const unconfiguredPreview = makePreviewHarness("ambient-only");
  await withAmbientEnv(settings, async () => {
    const withoutConfig = await Effect.scoped(
      Layer.build(WorkspaceDotyposLayer)
    ).pipe(
      Effect.provide(
        Layer.merge(
          previewExternalProviders({
            binding: bindingFor(pr1878),
            role: "api",
            dotypos: unconfiguredPreview.dotypos,
          }),
          validTaskPublicationFor(pr1878, "api")
        )
      ),
      Effect.result,
      Effect.runPromise
    );

    expect(withoutConfig).toMatchObject({
      _tag: "Failure",
      failure: disabledDotyposFailure,
    });
  });
  expect(unconfiguredPreview.builds.dotypos).toBe(0);

  for (const providers of [
    previewExternalProviders({ binding: bindingFor(pr1878), role: "api" }),
    previewExternalProviders(undefined),
    forgedUndefinedPreviewProviders(),
  ]) {
    const refused = await Effect.service(DotyposService).pipe(
      Effect.provide(
        WorkspaceDotyposLayer.pipe(
          Layer.provide(
            Layer.mergeAll(
              providers,
              validTaskPublicationFor(pr1878, "api"),
              configured(settings)
            )
          )
        )
      ),
      Effect.result,
      Effect.runPromise
    );

    expect(refused).toMatchObject({
      _tag: "Failure",
      failure: disabledDotyposFailure,
    });
  }

  expect(await resolveOrdinaryDotypos()).toBe(ordinary);
});
