import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { Caller } from "@deskohub/workspace-rpc";
import { Context, Effect, Exit, Layer, Option } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { unusedWorkspaceDatabase } from "../../../db/recording-database.test-utils";
import {
  PreviewTaskPublication,
  previewTaskPublication,
} from "../../../shared/backend/queue/preview-task-publication";
import { CurrentWorkspaceRequestHeaders } from "../../../shared/backend/workspace-request-context";
import { containerWebHandlerHost } from "../../../shared/container-web-handler";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "../../../shared/preview-external-providers";
import {
  bindingFor,
  configured,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../../shared/preview-runtime.test-utils";
import { toWebHandler } from "../../../shared/web-handler";
import { decideReleaseForCaller } from "../../account/auth/caller-release";
import { CoworkPassesReleaseGateForReminders } from "../../email-campaigns/automation/backend/pass-reminder-release";
import { OfficeReleaseGate } from "../../office/backend/office-release-gate";
import { OfficeReleaseGateForRun } from "../../office/backend/office-release-gate-run";
import {
  CoworkPassesReleaseGate,
  CoworkPassesReleaseGateForRun,
} from "../../passes/backend/cowork-passes-release-gate";
import { SeatingMapReleaseGate } from "../../reservation/backend/seating-map-release-gate";
import {
  StandaloneFeatureFlagSourcesLayer,
  standaloneFeatureFlagSources,
} from "./standalone-feature-flag-sources";
import {
  WorkspaceFeatureFlagService,
  WorkspaceFeatureFlagSourcesLoader,
} from "./workspace-feature-flag.service";

const ambientKeys = [
  "WORKSPACE_DEPLOYMENT_STAGE",
  "VERCEL_ENV",
  "POSTHOG_FEATURE_FLAG_OVERRIDES",
  "POSTHOG_API_KEY",
  "POSTHOG_API_HOST",
  "POSTHOG_PROJECT_ID",
  "NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN",
] as const;

const withAmbientProcessEnv = async <A>(
  overrides: Readonly<Partial<Record<(typeof ambientKeys)[number], string>>>,
  run: () => Promise<A>
): Promise<A> => {
  const previous = new Map<string, string | undefined>();
  for (const key of ambientKeys) {
    previous.set(key, process.env[key]);
    const next = overrides[key];
    if (next === undefined) {
      delete process.env[key];
    } else {
      process.env[key] = next;
    }
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of previous) {
      if (value === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = value;
      }
    }
  }
};

const forgedUndefinedProviders = (): Layer.Layer<PreviewExternalProviders> =>
  Reflect.apply(Layer.succeed, undefined, [
    PreviewExternalProviders,
    undefined,
  ]);

const forgedUndefinedPublication = (): Layer.Layer<PreviewTaskPublication> =>
  Reflect.apply(Layer.succeed, undefined, [PreviewTaskPublication, undefined]);

const readFlagsLayer = Layer.mergeAll(
  WorkspaceFeatureFlagService.Default,
  SeatingMapReleaseGate.Live,
  CoworkPassesReleaseGateForRun,
  OfficeReleaseGateForRun
).pipe(Layer.provide(StandaloneFeatureFlagSourcesLayer));

const readHostDecisions = (
  hostContext: Layer.Layer<never>,
  headers: Headers = new Headers()
) =>
  Effect.gen(function* () {
    const flags = yield* WorkspaceFeatureFlagService;
    const sources = yield* WorkspaceFeatureFlagSourcesLoader.pipe(
      Effect.flatMap((load) => Effect.promise(load))
    );
    const snapshot = yield* flags.evaluateFlags({
      flagKeys: [
        "discount_codes",
        "seating_map",
        "cowork_passes",
        "office_page",
      ],
    });
    return {
      sources,
      discountCodes: yield* flags.isEnabled("discount_codes"),
      discountDecision: yield* flags.decision("discount_codes"),
      seatingMap: yield* SeatingMapReleaseGate.isOpen,
      seatingMapDecision: yield* SeatingMapReleaseGate.decision,
      coworkPasses: yield* CoworkPassesReleaseGate.isOpen,
      officePage: yield* OfficeReleaseGate.isOpen,
      liveCoworkPasses: yield* flags.constantValue("cowork_passes", {
        requireLiveDefinition: true,
      }),
      snapshotDiscount: snapshot.getFlag("discount_codes"),
      snapshotOffice: snapshot.getFlag("office_page"),
    };
  }).pipe(
    Effect.provideService(CurrentWorkspaceRequestHeaders, headers),
    Effect.provide(
      Layer.merge(readFlagsLayer, StandaloneFeatureFlagSourcesLayer).pipe(
        Layer.provideMerge(hostContext)
      )
    ),
    Effect.runPromise
  );

const runWebHost = async (hostContext: Layer.Layer<never>) => {
  const host = await Effect.runPromise(
    containerWebHandlerHost.pipe(Effect.provide(hostContext))
  );
  const handler = toWebHandler(
    HttpRouter.add(
      "GET",
      "/",
      Effect.gen(function* () {
        const flags = yield* WorkspaceFeatureFlagService;
        return HttpServerResponse.jsonUnsafe({
          discountCodes: yield* flags.isEnabled("discount_codes"),
          seatingMap: yield* SeatingMapReleaseGate.isOpen,
          coworkPasses: yield* CoworkPassesReleaseGate.isOpen,
          officePage: yield* OfficeReleaseGate.isOpen,
        });
      }).pipe(Effect.provide(readFlagsLayer), Effect.orDie)
    ),
    { ...host, memoMap: Layer.makeMemoMapUnsafe() }
  );
  const response = await handler(
    new Request("https://workspace.example.test/")
  );
  return response.json();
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
  const calls = globalFetch.mock.calls.length;
  globalFetch.mockRestore();
  expect(calls).toBe(0);
});

describe("installed preview standalone feature flag sources", () => {
  // Runs first so the ordinary singleton classification cache is warm for the
  // rest of this suite too.
  test("ignores warmed ordinary cache and ambient process env while preserving ordinary sharing", async () => {
    const runtimeA = runtimeFor(1878, "api");
    const runtimeB = runtimeFor(18780, "tasks-worker");

    await withAmbientProcessEnv(
      {
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          discount_codes: true,
          office_page: true,
          cowork_passes: true,
        }),
      },
      async () => {
        // Warm up the ordinary process singleton first.
        const ordinaryWarm = await readHostDecisions(Layer.empty);
        expect(ordinaryWarm.sources).toBe(standaloneFeatureFlagSources);
        expect(ordinaryWarm.discountCodes).toBe(true);
        expect(ordinaryWarm.officePage).toBe(true);
        expect(ordinaryWarm.coworkPasses).toBe(true);

        // Installed preview host with no overrides sees everything closed.
        const emptyPreview = await readHostDecisions(
          Layer.mergeAll(
            previewExternalProviders({
              binding: bindingFor(runtimeA),
              role: "api",
            }),
            configured(runtimeSettingsFor(runtimeA))
          )
        );
        expect(emptyPreview.sources).not.toBe(standaloneFeatureFlagSources);
        expect(emptyPreview.discountCodes).toBe(false);
        expect(emptyPreview.officePage).toBe(false);
        expect(emptyPreview.coworkPasses).toBe(false);
        expect(emptyPreview.liveCoworkPasses).toEqual(Option.none());

        // Installed worker host with its own conflicting overrides ignores ambient values.
        const workerPreview = await readHostDecisions(
          Layer.mergeAll(
            previewExternalProviders({
              binding: bindingFor(runtimeB),
              role: "tasks-worker",
            }),
            configured({
              ...runtimeSettingsFor(runtimeB),
              POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
                discount_codes: false,
                seating_map: true,
              }),
            })
          )
        );
        expect(workerPreview.sources).not.toBe(standaloneFeatureFlagSources);
        expect(workerPreview.discountCodes).toBe(false);
        expect(workerPreview.officePage).toBe(false);
        expect(workerPreview.seatingMap).toBe(true);

        // Ordinary host still shares the warmed singleton afterwards.
        const ordinaryAfter = await readHostDecisions(Layer.empty);
        expect(ordinaryAfter.sources).toBe(standaloneFeatureFlagSources);
        expect(ordinaryAfter.discountCodes).toBe(true);
        expect(ordinaryAfter.officePage).toBe(true);
      }
    );
  });

  test("isolates conflicting overrides across concurrent api and worker hosts and nested web handlers", async () => {
    const apiA = runtimeFor(1878, "api");
    const apiB = runtimeFor(18780, "api");
    const workerC = runtimeFor(1878, "tasks-worker");

    const contextA = Layer.mergeAll(
      previewExternalProviders({
        binding: bindingFor(apiA),
        role: "api",
      }),
      previewTaskPublication(undefined),
      configured({
        ...runtimeSettingsFor(apiA),
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          discount_codes: true,
          seating_map: false,
          cowork_passes: true,
        }),
      })
    );
    const contextB = Layer.mergeAll(
      previewExternalProviders({
        binding: bindingFor(apiB),
        role: "api",
      }),
      previewTaskPublication(undefined),
      configured({
        ...runtimeSettingsFor(apiB),
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          discount_codes: false,
          seating_map: true,
          office_page: true,
        }),
      })
    );
    const contextC = Layer.mergeAll(
      previewExternalProviders({
        binding: bindingFor(workerC),
        role: "tasks-worker",
      }),
      previewTaskPublication(undefined),
      configured({
        ...runtimeSettingsFor(workerC),
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          seating_map: true,
          cowork_passes: false,
        }),
      })
    );

    const sharedHeaders = new Headers();
    const [a, b, c, webA, webB] = await Promise.all([
      readHostDecisions(contextA, sharedHeaders),
      readHostDecisions(contextB, sharedHeaders),
      readHostDecisions(contextC, sharedHeaders),
      runWebHost(contextA),
      runWebHost(contextB),
    ]);

    expect(a.sources).not.toBe(standaloneFeatureFlagSources);
    expect(b.sources).not.toBe(standaloneFeatureFlagSources);
    expect(c.sources).not.toBe(standaloneFeatureFlagSources);
    expect(a.sources).not.toBe(b.sources);
    expect(a.sources).not.toBe(c.sources);
    expect(b.sources).not.toBe(c.sources);

    expect({
      discountCodes: a.discountCodes,
      discountDecision: a.discountDecision,
      seatingMap: a.seatingMap,
      seatingMapDecision: a.seatingMapDecision,
      coworkPasses: a.coworkPasses,
      officePage: a.officePage,
      liveCoworkPasses: a.liveCoworkPasses,
      snapshotDiscount: a.snapshotDiscount,
      snapshotOffice: a.snapshotOffice,
    }).toEqual({
      discountCodes: true,
      discountDecision: true,
      seatingMap: false,
      seatingMapDecision: false,
      coworkPasses: true,
      officePage: false,
      liveCoworkPasses: Option.some(true),
      snapshotDiscount: true,
      snapshotOffice: false,
    });

    expect({
      discountCodes: b.discountCodes,
      discountDecision: b.discountDecision,
      seatingMap: b.seatingMap,
      seatingMapDecision: b.seatingMapDecision,
      coworkPasses: b.coworkPasses,
      officePage: b.officePage,
      liveCoworkPasses: b.liveCoworkPasses,
      snapshotDiscount: b.snapshotDiscount,
      snapshotOffice: b.snapshotOffice,
    }).toEqual({
      discountCodes: false,
      discountDecision: false,
      seatingMap: true,
      seatingMapDecision: true,
      coworkPasses: false,
      officePage: true,
      liveCoworkPasses: Option.none(),
      snapshotDiscount: false,
      snapshotOffice: true,
    });

    expect({
      discountCodes: c.discountCodes,
      seatingMap: c.seatingMap,
      coworkPasses: c.coworkPasses,
      officePage: c.officePage,
      liveCoworkPasses: c.liveCoworkPasses,
    }).toEqual({
      discountCodes: false,
      seatingMap: true,
      coworkPasses: false,
      officePage: false,
      liveCoworkPasses: Option.some(false),
    });

    expect(webA).toEqual({
      discountCodes: true,
      seatingMap: false,
      coworkPasses: true,
      officePage: false,
    });
    expect(webB).toEqual({
      discountCodes: false,
      seatingMap: true,
      coworkPasses: false,
      officePage: true,
    });
  });

  test("never runs remote production evaluation, management fetches, or snapshot fallbacks in installed previews", async () => {
    const runtime = runtimeFor(1878, "api");
    const posthogSettings: Settings = {
      POSTHOG_API_HOST: "https://posthog.invalid",
      POSTHOG_API_KEY: "unused-management-value",
      POSTHOG_PROJECT_ID: "204184",
      NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: "unused-project-value",
    };

    // Preview stage with management + project settings and no overrides:
    // never fetches PostHog and never opens flags from the committed snapshot.
    const previewConfig = observingConfig({
      ...runtimeSettingsFor(runtime),
      ...posthogSettings,
    });
    const previewResult = await readHostDecisions(
      Layer.mergeAll(
        previewExternalProviders({
          binding: bindingFor(runtime),
          role: "api",
        }),
        previewConfig.layer
      )
    );
    expect(previewResult.discountCodes).toBe(false);
    expect(previewResult.coworkPasses).toBe(false);
    expect(previewResult.officePage).toBe(false);
    expect(previewResult.seatingMap).toBe(false);
    expect(previewResult.liveCoworkPasses).toEqual(Option.none());
    const readSettings = [...previewConfig.observedConfigKeys];
    expect(readSettings.filter((key) => key.includes("POSTHOG"))).toEqual([
      "POSTHOG_FEATURE_FLAG_OVERRIDES",
    ]);

    // Misconfigured production stage on an installed preview:
    // rejects overrides, never evaluates remotely, never calls management API,
    // and fails closed on liveConstantValue.
    const productionStageContext = Layer.mergeAll(
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
      }),
      configured({
        ...runtimeSettingsFor(runtime),
        ...posthogSettings,
        WORKSPACE_DEPLOYMENT_STAGE: "production",
        VERCEL_ENV: "production",
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          discount_codes: true,
          cowork_passes: true,
        }),
      })
    );
    const productionStageResult = await Effect.gen(function* () {
      const flags = yield* WorkspaceFeatureFlagService;
      return {
        discountCodes: yield* flags.isEnabled("discount_codes"),
        discountDecision: yield* flags.decision("discount_codes"),
        coworkPasses: yield* CoworkPassesReleaseGate.isOpen,
        liveExit: yield* Effect.exit(
          flags.constantValue("cowork_passes", { requireLiveDefinition: true })
        ),
        reminderOpen: yield* CoworkPassesReleaseGate.isOpen.pipe(
          Effect.provide(CoworkPassesReleaseGateForReminders)
        ),
        reminderDecisionExit: yield* Effect.exit(
          CoworkPassesReleaseGate.decision.pipe(
            Effect.provide(CoworkPassesReleaseGateForReminders)
          )
        ),
      };
    }).pipe(
      Effect.provide(
        readFlagsLayer.pipe(Layer.provideMerge(productionStageContext))
      ),
      Effect.runPromise
    );

    expect(productionStageResult.discountCodes).toBe(false);
    expect(productionStageResult.discountDecision).toBe(false);
    expect(productionStageResult.coworkPasses).toBe(false);
    expect(Exit.isFailure(productionStageResult.liveExit)).toBe(true);
    expect(productionStageResult.reminderOpen).toBe(false);
    expect(Exit.isFailure(productionStageResult.reminderDecisionExit)).toBe(
      true
    );
  });

  test("every installed preview marker shape stays host-scoped without falling back to ambient env", async () => {
    const runtime = runtimeFor(1878, "api");
    const sibling = runtimeFor(18780, "api");
    const markers: readonly Layer.Layer<never>[] = [
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
      }),
      previewExternalProviders({
        binding: bindingFor(sibling),
        role: "api",
      }),
      previewExternalProviders(undefined),
      forgedUndefinedProviders(),
      previewTaskPublication(undefined),
      forgedUndefinedPublication(),
    ];

    await withAmbientProcessEnv(
      {
        WORKSPACE_DEPLOYMENT_STAGE: "preview",
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          discount_codes: true,
        }),
      },
      async () => {
        for (const marker of markers) {
          const unconfigured = await readHostDecisions(marker);
          expect(unconfigured.discountCodes).toBe(false);
          expect(await runWebHost(marker)).toMatchObject({
            discountCodes: false,
          });
          const result = await readHostDecisions(
            Layer.mergeAll(
              marker,
              configured({
                ...runtimeSettingsFor(runtime),
                POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
                  seating_map: true,
                }),
              })
            )
          );
          expect(result.sources).not.toBe(standaloneFeatureFlagSources);
          expect(result.discountCodes).toBe(false);
          expect(result.seatingMap).toBe(true);
        }
      }
    );
  });

  test("preserves per-host memoization, caller release rules, and reminder gates within an installed preview", async () => {
    const runtime = runtimeFor(1878, "api");
    const hostContext = Layer.mergeAll(
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
      }),
      configured({
        ...runtimeSettingsFor(runtime),
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          cowork_passes: true,
          seating_map: true,
        }),
      })
    );

    // Within one host MemoMap, multiple builds share one host-scoped sources instance.
    const [loaderA, loaderB] = await Effect.scoped(
      Effect.gen(function* () {
        const memoMap = yield* Layer.makeMemoMap;
        const scope = yield* Effect.scope;
        const first = yield* Layer.buildWithMemoMap(
          StandaloneFeatureFlagSourcesLayer,
          memoMap,
          scope
        );
        const second = yield* Layer.buildWithMemoMap(
          StandaloneFeatureFlagSourcesLayer,
          memoMap,
          scope
        );
        return [
          Context.get(first, WorkspaceFeatureFlagSourcesLoader),
          Context.get(second, WorkspaceFeatureFlagSourcesLoader),
        ] as const;
      })
    ).pipe(Effect.provide(hostContext), Effect.runPromise);

    const [sourcesA, sourcesB] = await Promise.all([loaderA(), loaderB()]);
    expect(sourcesA).toBe(sourcesB);
    expect(sourcesA).not.toBe(standaloneFeatureFlagSources);

    // Caller release and unattended reminder gate follow the host overrides.
    const caller = {
      correlationId: "72823c14-d2de-4a19-94ec-8b70ad590242",
      locale: "cs-CZ",
      clientAddress: Option.none(),
      userAgent: Option.none(),
    } satisfies typeof Caller.Service;

    const releaseDecision = await decideReleaseForCaller(
      Effect.all({
        coworkPasses: CoworkPassesReleaseGate.isOpen,
        seatingMap: SeatingMapReleaseGate.isOpen,
        officePage: OfficeReleaseGate.isOpen,
      }).pipe(Effect.provide(readFlagsLayer))
    ).pipe(
      Effect.provideService(Caller, caller),
      Effect.provide(Layer.merge(unusedWorkspaceDatabase, hostContext)),
      Effect.runPromise
    );

    expect(releaseDecision).toEqual({
      coworkPasses: true,
      seatingMap: true,
      officePage: false,
    });

    const reminderOpen = await CoworkPassesReleaseGate.isOpen.pipe(
      Effect.provide(
        CoworkPassesReleaseGateForReminders.pipe(
          Layer.provideMerge(hostContext)
        )
      ),
      Effect.runPromise
    );
    expect(reminderOpen).toBe(true);

    // GlobalRelease follows host overrides: on, off, and undecided.
    const releaseHost = Layer.mergeAll(
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
      }),
      configured({
        ...runtimeSettingsFor(runtime),
        POSTHOG_FEATURE_FLAG_OVERRIDES: JSON.stringify({
          cowork_passes: true,
          seating_map: false,
        }),
      })
    );
    const releases = await Effect.all({
      coworkPasses: CoworkPassesReleaseGate.release,
      seatingMap: SeatingMapReleaseGate.release,
      officePage: OfficeReleaseGate.release,
    }).pipe(
      Effect.provide(
        WorkspaceFeatureFlagService.Default.pipe(
          Layer.provide(StandaloneFeatureFlagSourcesLayer),
          Layer.provideMerge(releaseHost)
        )
      ),
      Effect.runPromise
    );
    expect(releases).toEqual({
      coworkPasses: "on",
      seatingMap: "off",
      officePage: "undecided",
    });

    // Malformed override JSON on one installed preview closes its flags without
    // affecting other hosts.
    const malformed = await readHostDecisions(
      Layer.mergeAll(
        previewExternalProviders({
          binding: bindingFor(runtime),
          role: "api",
        }),
        configured({
          ...runtimeSettingsFor(runtime),
          POSTHOG_FEATURE_FLAG_OVERRIDES: "{not-json",
        })
      )
    );
    expect(malformed.discountCodes).toBe(false);
    expect(malformed.coworkPasses).toBe(false);
    expect(malformed.seatingMap).toBe(false);
  });
});
