import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { CloudinaryPublicIdSchema } from "@deskohub/cloudinary";
import {
  CloudinaryService,
  type CloudinarySignedImageUploadInput,
  type ICloudinaryService,
} from "@deskohub/cloudinary/runtime";
import { DotyposService } from "@deskohub/dotypos";
import { GoogleCalendarService } from "@deskohub/google-calendar";
import { testEmailAddress } from "@deskohub/test-email";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Context, Data, Effect, Exit, Layer, Option, Redacted } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { readGalleryImages } from "../features/gallery/gallery-images";
import {
  PreviewTaskPublication,
  previewTaskPublication,
} from "./backend/queue/preview-task-publication";
import { CalendarResourceConfig } from "./calendar-resource-config";
import { WorkspaceCloudinaryFromConfig } from "./cloudinary";
import {
  ContainerCalendarResources,
  ContainerCheckoutGoogleCalendar,
  ContainerGoogleCalendar,
} from "./container-calendar";
import { ContainerDotypos } from "./container-dotypos";
import { containerWebHandlerHost } from "./container-web-handler";
import {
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
  observingConfig,
  type Runtime,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
  withAmbientEnv,
} from "./preview-runtime.test-utils";
import { toWebHandler } from "./web-handler";

const cloudinaryConfigKeys = [
  "NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
] as const;

const liveLikeCloudinarySettings: Settings = {
  NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "simulated-live-cloud",
  CLOUDINARY_API_KEY: "simulated-live-api-key",
  CLOUDINARY_API_SECRET: "simulated-live-api-secret",
};

const ordinaryProviderSettings: Settings = {
  ...liveLikeCloudinarySettings,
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

const disabledCloudinaryFailure = {
  _tag: "ConfigError",
  cause: {
    _tag: "SourceError",
    message:
      'Preview external provider "cloudinary" is disabled for this runtime.',
  },
};

const settingsFor = (runtime: Runtime): Settings => ({
  ...ordinaryProviderSettings,
  ...runtimeSettingsFor(runtime),
});

const sampleSignedUploadInput: CloudinarySignedImageUploadInput = {
  publicId: CloudinaryPublicIdSchema.make("avatars/preview/account-1/staging"),
  folder: "avatars/preview/account-1",
  transformation: "c_fill,g_face,h_256,w_256",
  allowedFormats: ["png", "jpg", "webp"],
  fallbackFormat: "webp",
};

const samplePublicId = CloudinaryPublicIdSchema.make(
  "avatars/preview/account-1/live"
);

const makeSyntheticCloudinary = (label: string) => {
  let builds = 0;
  let releases = 0;
  const operations: string[] = [];

  const service: ICloudinaryService = {
    getByPublicId: () => Effect.die(`unused getByPublicId in ${label}`),
    searchByFolder: () => Effect.die(`unused searchByFolder in ${label}`),
    listFolderAssets: (folder) =>
      Effect.sync(() => {
        operations.push(`list:${label}:${folder}`);
        return [];
      }),
    searchAll: () => Effect.die(`unused searchAll in ${label}`),
    searchByExpression: () =>
      Effect.die(`unused searchByExpression in ${label}`),
    listTaggedAssets: () => Effect.die(`unused listTaggedAssets in ${label}`),
    uploadImage: () => Effect.die(`unused uploadImage in ${label}`),
    signImageUpload: (input) =>
      Effect.sync(() => {
        operations.push(`sign:${label}:${input.publicId}`);
        return {
          url: `https://cloudinary.invalid/${label}/image/upload`,
          fields: {
            public_id: input.publicId,
            folder: input.folder,
            signature: `synthetic-sig-${label}`,
          },
        };
      }),
    destroyAsset: (publicId) =>
      Effect.sync(() => {
        operations.push(`destroy:${label}:${publicId}`);
        return "destroyed" as const;
      }),
    deleteResourcesByPublicIdPrefix: (prefix) =>
      Effect.sync(() => {
        operations.push(`deletePrefix:${label}:${prefix}`);
      }),
    renameAsset: () => Effect.die(`unused renameAsset in ${label}`),
  };

  const layer = Layer.effect(
    CloudinaryService,
    Effect.acquireRelease(
      Effect.sync(() => {
        builds += 1;
        return service;
      }),
      () =>
        Effect.sync(() => {
          releases += 1;
        })
    )
  );

  return {
    layer,
    service,
    operations,
    get builds() {
      return builds;
    },
    get releases() {
      return releases;
    },
  };
};

const untypedProviders = (
  ...args: unknown[]
): Layer.Layer<PreviewExternalProviders> =>
  Reflect.apply(previewExternalProviders, undefined, args);

const untypedExternalLayers = (...args: unknown[]) =>
  Reflect.apply(previewExternalLayers, undefined, args);

const forgedProviders = (
  ...service: unknown[]
): Layer.Layer<PreviewExternalProviders> =>
  Reflect.apply(Layer.succeed, undefined, [
    PreviewExternalProviders,
    ...service,
  ]);

const forgedPublication = (
  ...service: unknown[]
): Layer.Layer<PreviewTaskPublication> =>
  Reflect.apply(Layer.succeed, undefined, [PreviewTaskPublication, ...service]);

const expectNoCloudinaryConfigObserved = (
  observedConfigKeys: ReadonlySet<string>
) => {
  for (const key of cloudinaryConfigKeys) {
    expect(observedConfigKeys.has(key)).toBe(false);
  }
};

const buildWorkspaceCloudinary = async (
  settings: Settings,
  hostLayers: Layer.Layer<never>
) => {
  const observed = observingConfig(settings);
  const result = await Effect.scoped(
    Layer.build(WorkspaceCloudinaryFromConfig)
  ).pipe(
    Effect.provide(Layer.merge(hostLayers, observed.layer)),
    Effect.result,
    Effect.runPromise
  );
  return { result, observedConfigKeys: observed.observedConfigKeys };
};

const expectCloudinaryDisabled = async (
  settings: Settings,
  hostLayers: Layer.Layer<never>,
  synthetic?: ReturnType<typeof makeSyntheticCloudinary>
) => {
  const { result, observedConfigKeys } = await buildWorkspaceCloudinary(
    settings,
    hostLayers
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: disabledCloudinaryFailure,
  });
  expectNoCloudinaryConfigObserved(observedConfigKeys);
  const inspected = Bun.inspect(result, { depth: 10 });
  expect(inspected).not.toContain("synthetic:synthetic");
  expect(inspected).not.toContain("simulated-live-api-key");
  expect(inspected).not.toContain("simulated-live-api-secret");
  if (synthetic) {
    expect(synthetic.builds).toBe(0);
    expect(synthetic.operations).toEqual([]);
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

test("previewExternalLayers accepts cloudinary only for api and rejects invalid or worker inputs", () => {
  const synthetic = makeSyntheticCloudinary("validation");
  const accepted = previewExternalLayers(
    { cloudinary: synthetic.layer },
    "api"
  );
  expect(accepted).toEqual({ cloudinary: synthetic.layer });
  expect(Object.isFrozen(accepted)).toBe(true);

  const apiWithOthers = previewExternalLayers(
    { cloudinary: synthetic.layer, checkoutPayment: "mock" },
    "api"
  );
  expect(apiWithOthers).toEqual({
    cloudinary: synthetic.layer,
    checkoutPayment: "mock",
  });

  // Workers and unknown roles never accept cloudinary.
  expect(
    previewExternalLayers({ cloudinary: synthetic.layer }, "tasks-worker")
  ).toBeUndefined();
  expect(
    previewExternalLayers(
      { cloudinary: synthetic.layer, paymentFinalization: "mock" },
      "tasks-worker"
    )
  ).toBeUndefined();
  expect(
    untypedExternalLayers({ cloudinary: synthetic.layer }, "scheduler-worker")
  ).toBeUndefined();
  expect(
    untypedExternalLayers({ cloudinary: synthetic.layer }, undefined)
  ).toBeUndefined();

  // Explicit undefined, non-layers, getters, inherited, non-enumerable, and symbol keys fail closed.
  const badValues: unknown[] = [
    undefined,
    null,
    {},
    "mock",
    true,
    false,
    123,
    () => synthetic.layer,
  ];
  for (const bad of badValues) {
    expect(untypedExternalLayers({ cloudinary: bad }, "api")).toBeUndefined();
  }

  let getterReads = 0;
  const withGetter = Object.defineProperty({}, "cloudinary", {
    enumerable: true,
    get() {
      getterReads += 1;
      return synthetic.layer;
    },
  });
  expect(untypedExternalLayers(withGetter, "api")).toBeUndefined();
  expect(getterReads).toBe(0);

  expect(
    untypedExternalLayers(Object.create({ cloudinary: synthetic.layer }), "api")
  ).toBeUndefined();
  expect(
    untypedExternalLayers(
      Object.defineProperty({}, "cloudinary", {
        value: synthetic.layer,
        enumerable: false,
      }),
      "api"
    )
  ).toBeUndefined();
  expect(
    untypedExternalLayers({ [Symbol("cloudinary")]: synthetic.layer }, "api")
  ).toBeUndefined();
  expect(synthetic.builds).toBe(0);
});

test("installed api resolves WorkspaceCloudinaryFromConfig through its verified local layer without reading cloudinary config or trusting caller overrides", async () => {
  const runtime = runtimeFor(1878, "api");
  const settings = settingsFor(runtime);
  const h = makePreviewHarness("api-media");
  const synthetic = makeSyntheticCloudinary("pr1878-api");
  const callerOverride = makeSyntheticCloudinary("caller-override");

  const binding = bindingFor(runtime);
  const input = {
    binding,
    role: "api" as const,
    dotypos: h.dotypos,
    calendarResources: h.calendarResources,
    calendar: h.calendar,
    cloudinary: synthetic.layer,
    checkoutPayment: "mock" as const,
  };
  const providers = previewExternalProviders(input);

  // Mutate input and binding bytes after creation to prove snapshot isolation.
  binding.fill(0);
  Object.assign(input, {
    role: "tasks-worker",
    cloudinary: callerOverride.layer,
  });

  const observed = observingConfig(settings);
  const outcome = await withAmbientEnv(liveLikeCloudinarySettings, () =>
    Effect.gen(function* () {
      const cloudinary = yield* CloudinaryService;
      const dotypos = yield* DotyposService;
      const resources = yield* CalendarResourceConfig;
      const calendar = yield* GoogleCalendarService;
      const payment = yield* previewCheckoutPaymentProvider;

      const signed = yield* cloudinary.signImageUpload(sampleSignedUploadInput);
      const listed = yield* cloudinary.listFolderAssets(
        "avatars/preview/account-1"
      );
      const destroyed = yield* cloudinary.destroyAsset(samplePublicId);
      yield* cloudinary.deleteResourcesByPublicIdPrefix(samplePublicId);
      const tables = yield* dotypos.getTables();
      yield* calendar.listEvents({
        calendarId: resources.salesCalendarId,
        from: plainDateStringSchema.make("2099-07-01"),
        to: plainDateStringSchema.make("2099-07-01"),
      });
      return {
        signed,
        listed,
        destroyed,
        tables,
        resources,
        payment,
      };
    }).pipe(
      // Provide an outer caller override for CloudinaryService; WorkspaceCloudinaryFromConfig
      // must replace it with the verified installation-bound layer.
      Effect.provide(
        Layer.mergeAll(
          WorkspaceCloudinaryFromConfig,
          ContainerDotypos,
          ContainerCalendarResources,
          ContainerGoogleCalendar
        ).pipe(
          Layer.provideMerge(
            Layer.mergeAll(callerOverride.layer, providers, observed.layer)
          )
        )
      ),
      Effect.runPromise
    )
  );

  expect(outcome.signed.url).toBe(
    "https://cloudinary.invalid/pr1878-api/image/upload"
  );
  expect(outcome.signed.fields.signature).toBe("synthetic-sig-pr1878-api");
  expect(outcome.listed).toEqual([]);
  expect(outcome.destroyed).toBe("destroyed");
  expect(outcome.tables.map((t) => t.name)).toEqual(["Table api-media"]);
  expect(h.calendarQueries).toEqual(["api-media:api-media-sales"]);
  expect(outcome.payment).toEqual(Option.some("mock"));
  expect(synthetic.builds).toBe(1);
  expect(synthetic.releases).toBe(1);
  expect(synthetic.operations).toEqual([
    `sign:pr1878-api:${sampleSignedUploadInput.publicId}`,
    "list:pr1878-api:avatars/preview/account-1",
    `destroy:pr1878-api:${samplePublicId}`,
    `deletePrefix:pr1878-api:${samplePublicId}`,
  ]);
  expect(callerOverride.operations).toEqual([]);
  expectNoCloudinaryConfigObserved(observed.observedConfigKeys);

  // When cloudinary is omitted from an installed host, an outer caller override
  // must NOT be trusted or fall through.
  const withoutCloudinary = previewExternalProviders({
    binding: bindingFor(runtime),
    role: "api",
    dotypos: h.dotypos,
  });
  const overrideAttempt = observingConfig(settings);
  const overrideResult = await Effect.flatMap(CloudinaryService, (c) =>
    c.signImageUpload(sampleSignedUploadInput)
  ).pipe(
    Effect.provide(
      WorkspaceCloudinaryFromConfig.pipe(
        Layer.provide(
          Layer.mergeAll(
            callerOverride.layer,
            withoutCloudinary,
            overrideAttempt.layer
          )
        )
      )
    ),
    Effect.result,
    Effect.runPromise
  );
  expect(overrideResult).toMatchObject({
    _tag: "Failure",
    failure: disabledCloudinaryFailure,
  });
  expect(callerOverride.operations).toEqual([]);
  expectNoCloudinaryConfigObserved(overrideAttempt.observedConfigKeys);
});

test("missing marker half or absent ConfigProvider on an installed host fails closed before reading ambient env", async () => {
  const runtime = runtimeFor(1878, "api");
  const settings = settingsFor(runtime);
  const synthetic = makeSyntheticCloudinary("unconfigured-host");

  const validPublicationOnly = previewTaskPublication({
    binding: bindingFor(runtime),
    role: "api",
    access: {
      get: Effect.die("unexpected publication"),
      invalidate: () => Effect.die("unexpected invalidation"),
    },
    transport: Object.assign(
      () => Promise.reject(new Error("transport must stay unused")),
      { preconnect: globalThis.fetch.preconnect }
    ),
  });

  await withAmbientEnv(settings, async () => {
    // Missing PreviewExternalProviders when PreviewTaskPublication marks the installation.
    for (const markerOnly of [
      validPublicationOnly,
      previewTaskPublication(undefined),
      forgedPublication({}),
      forgedPublication(undefined),
    ]) {
      await expectCloudinaryDisabled(settings, markerOnly);

      // Even without an explicit ConfigProvider while process.env has live-like settings.
      const ambientOnly = await Effect.scoped(
        Layer.build(WorkspaceCloudinaryFromConfig)
      ).pipe(Effect.provide(markerOnly), Effect.result, Effect.runPromise);
      expect(ambientOnly).toMatchObject({
        _tag: "Failure",
        failure: disabledCloudinaryFailure,
      });
    }

    // Valid PreviewExternalProviders with cloudinary, but absent ConfigProvider:
    // must NOT verify against or fall back to ambient process.env.
    const validWithoutConfig = previewExternalProviders({
      binding: bindingFor(runtime),
      role: "api",
      cloudinary: synthetic.layer,
    });
    const noConfigResult = await Effect.scoped(
      Layer.build(WorkspaceCloudinaryFromConfig)
    ).pipe(
      Effect.provide(validWithoutConfig),
      Effect.result,
      Effect.runPromise
    );
    expect(noConfigResult).toMatchObject({
      _tag: "Failure",
      failure: disabledCloudinaryFailure,
    });
    expect(synthetic.builds).toBe(0);
  });
});

test("missing, explicit undefined, malformed, forged, worker, stale, or removed provider fails closed without reading cloudinary config", async () => {
  const apiRuntime = runtimeFor(1878, "api");
  const workerRuntime = runtimeFor(1878, "tasks-worker");
  const schedulerRuntime = runtimeFor(1878, "scheduler-worker");
  const apiSettings = settingsFor(apiRuntime);
  const workerSettings = settingsFor(workerRuntime);
  const h = makePreviewHarness("refused-media");

  await withAmbientEnv(apiSettings, async () => {
    // 1. Missing cloudinary on valid API host disables cloudinary while preserving other providers.
    const apiWithoutCloudinary = previewExternalProviders({
      binding: bindingFor(apiRuntime),
      role: "api",
      dotypos: h.dotypos,
      calendarResources: h.calendarResources,
      calendar: h.calendar,
    });
    await expectCloudinaryDisabled(apiSettings, apiWithoutCloudinary);
    expect(
      (
        await Effect.scoped(Layer.build(ContainerDotypos)).pipe(
          Effect.provide(
            Layer.merge(apiWithoutCloudinary, configured(apiSettings))
          ),
          Effect.result,
          Effect.runPromise
        )
      )._tag
    ).toBe("Success");

    // 2. tasks-worker without cloudinary preserves worker providers while disabling cloudinary.
    const validWorker = previewExternalProviders({
      binding: bindingFor(workerRuntime),
      role: "tasks-worker",
      dotypos: h.dotypos,
      calendarResources: h.calendarResources,
      calendar: h.calendar,
      paymentFinalization: "mock",
    });
    await expectCloudinaryDisabled(workerSettings, validWorker);
    expect(
      (
        await Effect.scoped(Layer.build(ContainerDotypos)).pipe(
          Effect.provide(Layer.merge(validWorker, configured(workerSettings))),
          Effect.result,
          Effect.runPromise
        )
      )._tag
    ).toBe("Success");
    expect(
      await previewPaymentFinalizationProvider.pipe(
        Effect.provide(Layer.merge(validWorker, configured(workerSettings))),
        Effect.result,
        Effect.runPromise
      )
    ).toMatchObject({ _tag: "Success", success: "mock" });

    // 3. tasks-worker or scheduler-worker supplied cloudinary fails closed completely.
    const workerSynthetic = makeSyntheticCloudinary("worker-refused");
    const workerWithCloudinary = untypedProviders({
      binding: bindingFor(workerRuntime),
      role: "tasks-worker",
      dotypos: h.dotypos,
      calendarResources: h.calendarResources,
      calendar: h.calendar,
      paymentFinalization: "mock",
      cloudinary: workerSynthetic.layer,
    });
    await expectCloudinaryDisabled(
      workerSettings,
      workerWithCloudinary,
      workerSynthetic
    );
    const workerProviders: readonly Layer.Layer<never, unknown>[] = [
      ContainerDotypos,
      ContainerCalendarResources,
      ContainerGoogleCalendar,
      ContainerCheckoutGoogleCalendar,
    ];
    for (const layer of workerProviders) {
      expect(
        (
          await Effect.scoped(Layer.build(layer)).pipe(
            Effect.provide(
              Layer.merge(workerWithCloudinary, configured(workerSettings))
            ),
            Effect.result,
            Effect.runPromise
          )
        )._tag
      ).toBe("Failure");
    }

    const schedulerSynthetic = makeSyntheticCloudinary("scheduler-refused");
    await expectCloudinaryDisabled(
      settingsFor(schedulerRuntime),
      untypedProviders({
        binding: bindingFor(schedulerRuntime),
        role: "scheduler-worker",
        cloudinary: schedulerSynthetic.layer,
      }),
      schedulerSynthetic
    );

    // 4. Explicit undefined, malformed, getter, inherited, non-enumerable, forged, and malformed bindings.
    const badSynthetic = makeSyntheticCloudinary("bad-input");
    let getterReads = 0;
    const validBinding = bindingFor(apiRuntime);
    const validText = new TextDecoder().decode(validBinding);

    const badProviderCases: readonly Layer.Layer<PreviewExternalProviders>[] = [
      previewExternalProviders(undefined),
      untypedProviders(null),
      untypedProviders({
        binding: validBinding,
        role: "api",
        dotypos: h.dotypos,
        cloudinary: undefined,
      }),
      untypedProviders({
        binding: validBinding,
        role: "api",
        cloudinary: null,
      }),
      untypedProviders({
        binding: validBinding,
        role: "api",
        cloudinary: {},
      }),
      untypedProviders({
        binding: validBinding,
        role: "api",
        cloudinary: "mock",
      }),
      untypedProviders(
        Object.defineProperty(
          { binding: validBinding, role: "api" },
          "cloudinary",
          {
            enumerable: true,
            get() {
              getterReads += 1;
              return badSynthetic.layer;
            },
          }
        )
      ),
      untypedProviders(
        Object.assign(Object.create({ cloudinary: badSynthetic.layer }), {
          binding: validBinding,
          role: "api",
        })
      ),
      untypedProviders(
        Object.defineProperty(
          { binding: validBinding, role: "api" },
          "cloudinary",
          { value: badSynthetic.layer, enumerable: false }
        )
      ),
      untypedProviders({
        binding: new Uint8Array(),
        role: "api",
        cloudinary: badSynthetic.layer,
      }),
      untypedProviders({
        binding: validBinding.slice(0, -1),
        role: "api",
        cloudinary: badSynthetic.layer,
      }),
      untypedProviders({
        binding: new TextEncoder().encode(` ${validText}`),
        role: "api",
        cloudinary: badSynthetic.layer,
      }),
      forgedProviders({}),
      forgedProviders({
        resolve: () => Effect.succeed(badSynthetic.layer),
      }),
      forgedProviders(undefined),
    ];

    for (const providers of badProviderCases) {
      await expectCloudinaryDisabled(apiSettings, providers, badSynthetic);
      await expectCloudinaryDisabled(
        {
          ...ordinaryProviderSettings,
          WORKSPACE_DEPLOYMENT_STAGE: "production",
        },
        providers,
        badSynthetic
      );
    }
    expect(getterReads).toBe(0);

    // 5. Supplied layer missing CloudinaryService, providing non-object, or failing to build.
    class SecretBuildFailure extends Data.TaggedError("SecretBuildFailure")<{
      readonly detail: string;
    }> {}

    const brokenLayerCases = [
      untypedProviders({
        binding: validBinding,
        role: "api",
        cloudinary: Layer.empty,
      }),
      untypedProviders({
        binding: validBinding,
        role: "api",
        cloudinary: h.dotypos,
      }),
      untypedProviders({
        binding: validBinding,
        role: "api",
        cloudinary: Reflect.apply(Layer.succeed, undefined, [
          CloudinaryService,
          undefined,
        ]),
      }),
      untypedProviders({
        binding: validBinding,
        role: "api",
        cloudinary: Layer.effect(
          CloudinaryService,
          Effect.fail(
            new SecretBuildFailure({ detail: "secret-cloudinary-layer-error" })
          )
        ),
      }),
    ];
    for (const providers of brokenLayerCases) {
      const { result, observedConfigKeys } = await buildWorkspaceCloudinary(
        apiSettings,
        providers
      );
      expect(result).toMatchObject({
        _tag: "Failure",
        failure: disabledCloudinaryFailure,
      });
      expectNoCloudinaryConfigObserved(observedConfigKeys);
      expect(Bun.inspect(result, { depth: 10 })).not.toContain(
        "secret-cloudinary-layer-error"
      );
    }

    // 6. Stale deployment, mismatched PR/role/runtime/DB/stage settings.
    const staleSynthetic = makeSyntheticCloudinary("stale-host");
    const validApiCloudinary = previewExternalProviders({
      binding: validBinding,
      role: "api",
      cloudinary: staleSynthetic.layer,
    });

    const redeployed = runtimeFor(1878, "api");
    redeployed.input.expected.deploymentId = "dpl_Redeployed1878";
    redeployed.input.env.WORKSPACE_PREVIEW_DEPLOYMENT_ID = "dpl_Redeployed1878";

    const mismatchedSettings: Settings[] = [
      settingsFor(runtimeFor(18780, "api")),
      workerSettings,
      settingsFor(redeployed),
      { ...apiSettings, WORKSPACE_DEPLOYMENT_STAGE: "production" },
      { ...apiSettings, WORKSPACE_DEPLOYMENT_STAGE: "sandbox" },
      { ...apiSettings, WORKSPACE_SERVICE_ROLE: "tasks-worker" },
      {
        ...apiSettings,
        DATABASE_URL: Redacted.value(
          runtimeFor(18780, "api").input.databaseUrl
        ),
      },
      {
        ...apiSettings,
        WORKSPACE_PREVIEW_WORKER_ORIGIN:
          apiRuntime.resources.service_origins.api,
      },
      ...[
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
      ].flatMap((name): Settings[] => [
        { ...apiSettings, [name]: undefined },
        { ...apiSettings, [name]: "" },
        {
          ...apiSettings,
          [name]:
            name === "DATABASE_URL"
              ? apiSettings[name]?.replace("@ep-", "@ep-x")
              : `${apiSettings[name]}x`,
        },
      ]),
    ];

    for (const mismatched of mismatchedSettings) {
      await expectCloudinaryDisabled(
        mismatched,
        validApiCloudinary,
        staleSynthetic
      );
    }

    // Stale binding against current runtime.
    const redeployedBindingProviders = previewExternalProviders({
      binding: bindingFor(redeployed),
      role: "api",
      cloudinary: staleSynthetic.layer,
    });
    await expectCloudinaryDisabled(
      apiSettings,
      redeployedBindingProviders,
      staleSynthetic
    );

    // 7. Removed / shadowed provider (inner undefined or inner without cloudinary).
    const shadowedSynthetic = makeSyntheticCloudinary("shadowed");
    const outerValid = previewExternalProviders({
      binding: validBinding,
      role: "api",
      cloudinary: shadowedSynthetic.layer,
    });
    await expectCloudinaryDisabled(
      apiSettings,
      Layer.merge(outerValid, previewExternalProviders(undefined)),
      shadowedSynthetic
    );
    await expectCloudinaryDisabled(
      apiSettings,
      Layer.merge(
        outerValid,
        previewExternalProviders({ binding: validBinding, role: "api" })
      ),
      shadowedSynthetic
    );

    // Post-creation addition of cloudinary to the input object cannot activate it.
    const lateInput = {
      binding: validBinding,
      role: "api" as const,
    };
    const withoutLate = previewExternalProviders(lateInput);
    Object.assign(lateInput, { cloudinary: shadowedSynthetic.layer });
    await expectCloudinaryDisabled(apiSettings, withoutLate, shadowedSynthetic);
  });
});

test("independent preview hosts stay isolated across fibers and nested web handlers with lazy construction, MemoMap sharing, and scoped release", async () => {
  const apiA = runtimeFor(1878, "api");
  const apiB = runtimeFor(18780, "api");
  const worker = runtimeFor(1878, "tasks-worker");
  expect(apiA.input.expected.commitSha).toBe(apiB.input.expected.commitSha);

  const syntheticA = makeSyntheticCloudinary("host-1878");
  const syntheticB = makeSyntheticCloudinary("host-18780");
  const providersA = previewExternalProviders({
    binding: bindingFor(apiA),
    role: "api",
    cloudinary: syntheticA.layer,
  });
  const providersB = previewExternalProviders({
    binding: bindingFor(apiB),
    role: "api",
    cloudinary: syntheticB.layer,
  });
  const providersNoMedia = previewExternalProviders({
    binding: bindingFor(apiA),
    role: "api",
  });
  const providersWorker = previewExternalProviders({
    binding: bindingFor(worker),
    role: "tasks-worker",
  });

  // Concurrent fibers: two installed API hosts, one API host without cloudinary,
  // one worker host, and one ordinary host.
  const fiberResults = await Effect.forEach(
    [
      Layer.merge(providersA, configured(settingsFor(apiA))),
      Layer.merge(providersB, configured(settingsFor(apiB))),
      Layer.merge(providersNoMedia, configured(settingsFor(apiA))),
      Layer.merge(providersWorker, configured(settingsFor(worker))),
      configured(liveLikeCloudinarySettings),
    ],
    (host) =>
      Effect.flatMap(CloudinaryService, (cloudinary) =>
        cloudinary.signImageUpload(sampleSignedUploadInput)
      ).pipe(
        Effect.provide(WorkspaceCloudinaryFromConfig.pipe(Layer.provide(host))),
        Effect.result
      ),
    { concurrency: "unbounded" }
  ).pipe(Effect.runPromise);

  expect(fiberResults[0]).toMatchObject({
    _tag: "Success",
    success: { url: "https://cloudinary.invalid/host-1878/image/upload" },
  });
  expect(fiberResults[1]).toMatchObject({
    _tag: "Success",
    success: { url: "https://cloudinary.invalid/host-18780/image/upload" },
  });
  expect(fiberResults[2]).toMatchObject({
    _tag: "Failure",
    failure: disabledCloudinaryFailure,
  });
  expect(fiberResults[3]).toMatchObject({
    _tag: "Failure",
    failure: disabledCloudinaryFailure,
  });
  expect(fiberResults[4]).toMatchObject({
    _tag: "Success",
    success: {
      url: "https://api.cloudinary.com/v1_1/simulated-live-cloud/image/upload",
      fields: { api_key: "simulated-live-api-key" },
    },
  });

  // Independent nested web handlers via containerWebHandlerHost + toWebHandler.
  const makeNestedHandler = async (
    runtime: Runtime,
    synthetic: ReturnType<typeof makeSyntheticCloudinary>
  ) => {
    const host = await Effect.runPromise(
      containerWebHandlerHost.pipe(
        Effect.provide(
          Layer.merge(
            previewExternalProviders({
              binding: bindingFor(runtime),
              role: "api",
              cloudinary: synthetic.layer,
            }),
            configured(settingsFor(runtime))
          )
        )
      )
    );
    return toWebHandler(
      HttpRouter.add(
        "GET",
        "/",
        Effect.flatMap(CloudinaryService, (cloudinary) =>
          cloudinary.signImageUpload(sampleSignedUploadInput)
        ).pipe(
          Effect.provide(WorkspaceCloudinaryFromConfig),
          Effect.map((signed) => HttpServerResponse.jsonUnsafe(signed)),
          Effect.orDie
        )
      ),
      { ...host, memoMap: Layer.makeMemoMapUnsafe() }
    );
  };

  const webA = makeSyntheticCloudinary("web-1878");
  const webB = makeSyntheticCloudinary("web-18780");
  const [handlerA, handlerB] = await Promise.all([
    makeNestedHandler(apiA, webA),
    makeNestedHandler(apiB, webB),
  ]);
  expect(webA.builds).toBe(0);
  expect(webB.builds).toBe(0);

  const [resA, resB] = await Promise.all([
    handlerA(new Request("https://workspace.example.test/")),
    handlerB(new Request("https://workspace.example.test/")),
  ]);
  expect(await resA.json()).toMatchObject({
    url: "https://cloudinary.invalid/web-1878/image/upload",
  });
  expect(await resB.json()).toMatchObject({
    url: "https://cloudinary.invalid/web-18780/image/upload",
  });
  expect(webA.builds).toBe(1);
  expect(webB.builds).toBe(1);

  // Lazy construction, MemoMap sharing within one build, and scoped release.
  const memoSynthetic = makeSyntheticCloudinary("memo");
  const memoProviders = previewExternalProviders({
    binding: bindingFor(apiA),
    role: "api",
    cloudinary: memoSynthetic.layer,
  });
  expect(memoSynthetic.builds).toBe(0);

  class ConsumerA extends Context.Service<ConsumerA, string>()(
    "test/CloudinaryConsumerA"
  ) {}
  class ConsumerB extends Context.Service<ConsumerB, string>()(
    "test/CloudinaryConsumerB"
  ) {}

  const graph = Layer.mergeAll(
    Layer.effect(
      ConsumerA,
      Effect.flatMap(CloudinaryService, (c) =>
        c
          .signImageUpload(sampleSignedUploadInput)
          .pipe(Effect.map((s) => s.url))
      )
    ).pipe(Layer.provide(WorkspaceCloudinaryFromConfig)),
    Layer.effect(
      ConsumerB,
      Effect.flatMap(CloudinaryService, (c) => c.destroyAsset(samplePublicId))
    ).pipe(Layer.provide(WorkspaceCloudinaryFromConfig))
  );

  await Effect.scoped(
    Effect.gen(function* () {
      const memoMap = yield* Layer.makeMemoMap;
      const scope = yield* Effect.scope;
      const built = yield* Layer.buildWithMemoMap(graph, memoMap, scope);
      expect(Context.get(built, ConsumerA)).toBe(
        "https://cloudinary.invalid/memo/image/upload"
      );
      expect(Context.get(built, ConsumerB)).toBe("destroyed");
      expect(memoSynthetic.builds).toBe(1);
      expect(memoSynthetic.releases).toBe(0);
    })
  ).pipe(
    Effect.provide(Layer.merge(memoProviders, configured(settingsFor(apiA)))),
    Effect.runPromise
  );

  expect(memoSynthetic.releases).toBe(1);
});

test("ordinary host preserves live CloudinaryService creation and ordinary config failures", async () => {
  const signed = await Effect.flatMap(CloudinaryService, (cloudinary) =>
    cloudinary.signImageUpload(sampleSignedUploadInput)
  ).pipe(
    Effect.provide(
      WorkspaceCloudinaryFromConfig.pipe(
        Layer.provide(configured(liveLikeCloudinarySettings))
      )
    ),
    Effect.runPromise
  );

  expect(signed.url).toBe(
    "https://api.cloudinary.com/v1_1/simulated-live-cloud/image/upload"
  );
  expect(signed.fields.api_key).toBe("simulated-live-api-key");
  expect(signed.fields.public_id).toBe(sampleSignedUploadInput.publicId);
  expect(signed.fields.signature).toBeTruthy();

  // Missing ordinary config fails with ordinary ConfigError, not the preview-disabled SourceError.
  const missingExit = await Effect.runPromiseExit(
    Effect.scoped(Layer.build(WorkspaceCloudinaryFromConfig)).pipe(
      Effect.provide(configured({}))
    )
  );
  expect(Exit.isFailure(missingExit)).toBe(true);
  const inspectedMissing = Bun.inspect(missingExit, { depth: 6 });
  expect(inspectedMissing).toContain("ConfigError");
  expect(inspectedMissing).not.toContain("Preview external provider");

  // Blank ordinary config fails with CloudinaryConfigError from runtime validation.
  const blankExit = await Effect.runPromiseExit(
    Effect.scoped(Layer.build(WorkspaceCloudinaryFromConfig)).pipe(
      Effect.provide(
        configured({
          NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "   ",
          CLOUDINARY_API_KEY: "simulated-live-api-key",
          CLOUDINARY_API_SECRET: "simulated-live-api-secret",
        })
      )
    )
  );
  expect(Exit.isFailure(blankExit)).toBe(true);
  expect(Bun.inspect(blankExit, { depth: 6 })).toContain(
    "CloudinaryConfigError"
  );
});

test("an incomplete media service cannot run even its working gallery method", async () => {
  const runtime = runtimeFor(1878, "api");
  let reads = 0;
  let calls = 0;
  const gallery = {
    listTaggedAssets: () => {
      calls += 1;
      return Effect.succeed([]);
    },
  };
  const full = { ...makeSyntheticCloudinary("partial").service, ...gallery };
  const withGetter = Object.defineProperty({ ...full }, "uploadImage", {
    get() {
      reads += 1;
      return full.uploadImage;
    },
  });
  const proxied = new Proxy(full, {
    getOwnPropertyDescriptor: () => {
      reads += 1;
      throw new Error("Unexpected media descriptor");
    },
  });
  const services = [
    gallery,
    ...Object.keys(full).map((field) => ({ ...full, [field]: undefined })),
    withGetter,
    proxied,
  ];
  for (const service of services) {
    const providers = untypedProviders({
      binding: bindingFor(runtime),
      role: "api",
      cloudinary: Reflect.apply(Layer.succeed, undefined, [
        CloudinaryService,
        service,
      ]),
    });
    const observed = observingConfig(settingsFor(runtime));
    const result = await readGalleryImages({
      expression: [["gallery"]],
      options: {},
    }).pipe(
      Effect.provide(
        WorkspaceCloudinaryFromConfig.pipe(
          Layer.provide(Layer.merge(providers, observed.layer))
        )
      ),
      Effect.result,
      Effect.runPromise
    );
    expect(calls).toBe(0);
    expect(reads).toBe(0);
    expectNoCloudinaryConfigObserved(observed.observedConfigKeys);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: disabledCloudinaryFailure,
    });
  }
});
