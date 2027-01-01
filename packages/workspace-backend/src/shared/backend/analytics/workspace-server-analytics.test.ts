import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { savedConsentCookieValue } from "@deskohub/workspace-domain/shared/utils/consent-cookie.test-utils";
import {
  POSTHOG_DISTINCT_ID_COOKIE,
  POSTHOG_SESSION_ID_COOKIE,
} from "@deskohub/workspace-domain/shared/utils/posthog-session-cookies";
import { ConfigProvider, Effect, Exit, Layer, Logger } from "effect";
import { HttpRouter, HttpServerResponse } from "effect/http";
import { PostHog } from "posthog-node";
import { containerWebHandlerHost } from "../../container-web-handler";
import { previewExternalProviders } from "../../preview-external-providers";
import {
  bindingFor,
  configured,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
} from "../../preview-runtime.test-utils";
import { toWebHandler } from "../../web-handler";
import { previewTaskPublication } from "../queue/preview-task-publication";
import { CurrentWorkspaceRequestHeaders } from "../workspace-request-context";
import {
  type AnalyticsCaptureClient,
  AnalyticsEventDelivery,
  type AnalyticsEventMessage,
  flushServerAnalytics,
  flushServerAnalyticsAtEnd,
  flushServerAnalyticsUnlessAtEnd,
} from "./analytics-event-delivery.service";
import {
  forgedUndefinedPublication,
  malformedProviders,
  otherPreviewMarkers,
} from "./preview-analytics.test-utils";
import {
  ServerAnalytics,
  ServerAnalyticsDeployment,
  type ServerEvent,
} from "./server-analytics.service";
import {
  WorkspaceAnalyticsEventDeliveryLayer,
  WorkspaceServerAnalyticsLayer,
  WorkspaceServerEventRequestContextLayer,
} from "./workspace-server-analytics";

const captureClientKey = Symbol.for(
  "@deskohub-workspace/analytics/capture-client"
);

type CapturedEvent = Parameters<AnalyticsCaptureClient["capture"]>[0];

const timestamp = Temporal.Instant.from("2026-06-17T12:00:00.000Z");

const consentCookie = (categories: readonly unknown[]) =>
  `cc_cookie=${savedConsentCookieValue({ categories })}`;

const consentedVisitorHeaders = new Headers({
  cookie: `${consentCookie(["necessary", "analytics"])}; ${POSTHOG_DISTINCT_ID_COOKIE}=synthetic-browser-id; ${POSTHOG_SESSION_ID_COOKIE}=synthetic-session-id`,
});

const declinedVisitorHeaders = new Headers({
  cookie: `${consentCookie(["necessary"])}; ${POSTHOG_DISTINCT_ID_COOKIE}=synthetic-browser-id; ${POSTHOG_SESSION_ID_COOKIE}=synthetic-session-id`,
});

const malformedConsentHeaders = new Headers({
  cookie: `${consentCookie(["analytics", 123])}; ${POSTHOG_DISTINCT_ID_COOKIE}=synthetic-browser-id; ${POSTHOG_SESSION_ID_COOKIE}=synthetic-session-id`,
});

const makeRecordEvent = (name: string): ServerEvent => ({
  name,
  subject: {
    kind: "record",
    recordId: `record:${name}`,
    occurrenceId: `occurrence:${name}`,
  },
  properties: { marker: name },
  timestamp,
});

const makeVisitorEvent = (name: string): ServerEvent => ({
  name,
  subject: {
    kind: "visitor",
    occurrenceId: `visitor:${name}`,
    result: "available",
  },
  properties: { marker: name },
  timestamp,
});

const warmOrdinarySyntheticClient = async () => {
  let connections = 0;
  let flushes = 0;
  const captured: CapturedEvent[] = [];
  await Effect.runPromise(
    Effect.flatMap(AnalyticsEventDelivery, () => Effect.void).pipe(
      Effect.provide(
        AnalyticsEventDelivery.layer(() => {
          connections += 1;
          return {
            capture: (event) => void captured.push(event),
            flush: async () => {
              flushes += 1;
            },
          };
        })
      )
    )
  );
  return {
    captured,
    connections: () => connections,
    flushes: () => flushes,
  };
};

const captureThroughWorkspace = (
  event: ServerEvent,
  hostContext: Layer.Layer<never> = Layer.empty,
  headers?: Headers
) =>
  Effect.flatMap(ServerAnalytics, (analytics) => analytics.capture(event)).pipe(
    headers
      ? Effect.provideService(CurrentWorkspaceRequestHeaders, headers)
      : (effect) => effect,
    Effect.provide(
      WorkspaceServerAnalyticsLayer.pipe(Layer.provideMerge(hostContext))
    ),
    Effect.runPromise
  );

const runWebAnalyticsHost = async (
  eventName: string,
  hostContext: Layer.Layer<never>
) => {
  const host = await Effect.runPromise(
    containerWebHandlerHost.pipe(Effect.provide(hostContext))
  );
  const handler = toWebHandler(
    HttpRouter.add(
      "POST",
      "/capture",
      Effect.gen(function* () {
        const analytics = yield* ServerAnalytics;
        yield* analytics.capture(makeRecordEvent(eventName));
        yield* flushServerAnalyticsUnlessAtEnd;
        return HttpServerResponse.jsonUnsafe({ ok: true });
      }).pipe(
        flushServerAnalyticsAtEnd,
        Effect.provide(WorkspaceServerAnalyticsLayer),
        Effect.orDie
      )
    ),
    { ...host, memoMap: Layer.makeMemoMapUnsafe() }
  );
  const response = await handler(
    new Request("https://workspace.example.test/capture", { method: "POST" })
  );
  expect(response.status).toBe(200);
};

// Effect snapshots process.env once in ConfigProvider.fromEnv(). Run ambient
// credential tests in a fresh subprocess so the snapshot includes synthetic
// PostHog credentials without leaking them to sibling tests.
const testWithAmbientPostHogEnv = (name: string, run: () => Promise<void>) => {
  if (process.env.WORKSPACE_ANALYTICS_AMBIENT_TEST === name) {
    test(name, run);
    return;
  }
  test(name, async () => {
    const child = Bun.spawn(
      [
        process.execPath,
        "--no-env-file",
        "test",
        "--no-install",
        "--test-name-pattern",
        name,
        import.meta.path,
      ],
      {
        env: {
          ...process.env,
          WORKSPACE_ANALYTICS_AMBIENT_TEST: name,
          NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: "phc_synthetic_ambient",
          POSTHOG_INGEST_HOST: "https://posthog.invalid",
          WORKSPACE_DEPLOYMENT_STAGE: "production",
          VERCEL_ENV: "production",
          POSTHOG_FEATURE_FLAG_OVERRIDES: "{not-json",
        },
        stdout: "pipe",
        stderr: "pipe",
      }
    );
    const [exitCode, output, errors] = await Promise.all([
      child.exited,
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
    ]);
    expect(exitCode, output + errors).toBe(0);
  });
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
  const fetchCalls = globalFetch.mock.calls.length;
  globalFetch.mockRestore();
  Reflect.deleteProperty(globalThis, captureClientKey);
  expect(fetchCalls).toBe(0);
});

describe("Workspace server analytics", () => {
  test("captures without PostHog configuration, dropping the event", async () => {
    const exit = await Effect.flatMap(ServerAnalytics, (analytics) =>
      analytics.capture({
        name: "synthetic event",
        subject: {
          kind: "record",
          recordId: "synthetic-record",
          occurrenceId: "synthetic-record",
        },
        properties: {},
        timestamp,
      })
    ).pipe(
      Effect.provide(WorkspaceServerAnalyticsLayer),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({})
      ),
      Effect.runPromiseExit
    );

    expect(Exit.isSuccess(exit)).toBe(true);
  });

  test("isolates installed previews from a warm ordinary capture client across interleaved sequential, concurrent, and web-handler runs", async () => {
    const ordinaryConfig = configured({
      NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: "phc_synthetic_ordinary",
      POSTHOG_INGEST_HOST: "https://posthog.invalid",
      WORKSPACE_DEPLOYMENT_STAGE: "production",
    });

    // Warm the ordinary process capture client first with a synthetic recorder.
    const warm = await warmOrdinarySyntheticClient();

    await captureThroughWorkspace(
      makeRecordEvent("ordinary warm-up"),
      ordinaryConfig
    );
    await Effect.runPromise(flushServerAnalytics);

    expect(warm.connections()).toBe(1);
    expect(warm.flushes()).toBe(1);
    expect(warm.captured.map(({ event }) => event)).toEqual([
      "ordinary warm-up",
    ]);

    const apiRuntime = runtimeFor(1878, "api");
    const workerRuntime = runtimeFor(18780, "tasks-worker");
    const previewConfig = observingConfig({
      ...runtimeSettingsFor(apiRuntime),
      NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: "phc_synthetic_preview",
      POSTHOG_INGEST_HOST: "https://posthog.invalid",
      WORKSPACE_DEPLOYMENT_STAGE: "production",
      VERCEL_ENV: "production",
      POSTHOG_FEATURE_FLAG_OVERRIDES: "{not-json",
    });

    const previewHosts: readonly (readonly [string, Layer.Layer<never>])[] = [
      [
        "valid api providers with posthog config",
        Layer.mergeAll(
          previewExternalProviders({
            binding: bindingFor(apiRuntime),
            role: "api",
          }),
          previewConfig.layer
        ),
      ],
      [
        "valid worker providers with posthog config",
        Layer.mergeAll(
          previewExternalProviders({
            binding: bindingFor(workerRuntime),
            role: "tasks-worker",
          }),
          configured({
            ...runtimeSettingsFor(workerRuntime),
            NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: "phc_synthetic_worker",
            POSTHOG_INGEST_HOST: "https://posthog.invalid",
          })
        ),
      ],
      ...otherPreviewMarkers(),
    ];

    // Interleave preview hosts with ordinary runs.
    for (const [label, host] of previewHosts) {
      await captureThroughWorkspace(makeRecordEvent(`preview:${label}`), host);
      await Effect.runPromise(
        flushServerAnalyticsAtEnd(Effect.void).pipe(Effect.provide(host))
      );
    }

    // Interleave concurrent preview hosts, nested web handlers, and ordinary hosts.
    await Promise.all([
      ...previewHosts.map(([label, host]) =>
        captureThroughWorkspace(
          makeRecordEvent(`concurrent-preview:${label}`),
          host
        )
      ),
      runWebAnalyticsHost(
        "preview web api",
        previewHosts[0]?.[1] ?? Layer.empty
      ),
      runWebAnalyticsHost("preview web forged", forgedUndefinedPublication()),
      captureThroughWorkspace(
        makeRecordEvent("ordinary concurrent"),
        ordinaryConfig
      ),
      runWebAnalyticsHost("ordinary web", ordinaryConfig),
    ]);

    await captureThroughWorkspace(
      makeRecordEvent("ordinary final"),
      ordinaryConfig
    );

    expect(warm.connections()).toBe(1);
    expect(warm.flushes()).toBe(2);
    expect(warm.captured.map(({ event }) => event).sort()).toEqual([
      "ordinary concurrent",
      "ordinary final",
      "ordinary warm-up",
      "ordinary web",
    ]);
    // Preview delivery never consults PostHog credentials or overrides.
    expect(
      [...previewConfig.observedConfigKeys].filter((key) =>
        key.includes("POSTHOG")
      )
    ).toEqual([]);
  });

  testWithAmbientPostHogEnv(
    "never creates a capture client from ambient credentials on cold installed previews and stays isolated once an ordinary client warms",
    async () => {
      const runtime = runtimeFor(1878, "api");
      const markers: readonly Layer.Layer<never>[] = [
        previewExternalProviders({
          binding: bindingFor(runtime),
          role: "api",
        }),
        ...otherPreviewMarkers().map(([, marker]) => marker),
      ];

      const warnings: unknown[] = [];
      const captureWarnings = Logger.layer([
        Logger.make(({ logLevel, message }) => {
          if (logLevel === "Warn") warnings.push(message);
        }),
      ]);

      // Cold process with ambient PostHog credentials and no explicit ConfigProvider.
      for (const marker of markers) {
        await Effect.runPromise(
          Effect.flatMap(ServerAnalytics, (analytics) =>
            analytics.capture(makeRecordEvent("cold ambient preview"))
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                WorkspaceServerAnalyticsLayer,
                captureWarnings
              ).pipe(Layer.provideMerge(marker))
            )
          )
        );
        await Effect.runPromise(
          Effect.flatMap(AnalyticsEventDelivery, () => Effect.void).pipe(
            Effect.provide(
              WorkspaceAnalyticsEventDeliveryLayer.pipe(
                Layer.provideMerge(marker)
              )
            )
          )
        );
      }

      expect(Reflect.get(globalThis, captureClientKey)).toBeUndefined();
      // Ambient malformed overrides were never read or warned on.
      expect(warnings).toEqual([]);

      // Now warm the ordinary capture client and interleave ambient-env previews.
      const warm = await warmOrdinarySyntheticClient();
      await captureThroughWorkspace(makeRecordEvent("ordinary after cold"));

      for (const marker of markers) {
        await captureThroughWorkspace(
          makeRecordEvent("warm ambient preview"),
          marker
        );
        await Effect.runPromise(
          flushServerAnalytics.pipe(Effect.provide(marker))
        );
      }

      await captureThroughWorkspace(makeRecordEvent("ordinary final"));
      await Effect.runPromise(flushServerAnalytics);

      expect(warm.connections()).toBe(1);
      expect(warm.flushes()).toBe(1);
      expect(warm.captured.map(({ event }) => event)).toEqual([
        "ordinary after cold",
        "ordinary final",
      ]);
    }
  );

  test("preserves explicit recording layers, visitor consent rules, and log privacy on both ordinary and installed preview hosts", async () => {
    const runtime = runtimeFor(1878, "api");
    const previewHost = previewExternalProviders({
      binding: bindingFor(runtime),
      role: "api",
    });

    // 1. Explicit injected recording layer still records on an installed preview host.
    const recorded: AnalyticsEventMessage[] = [];
    const explicitRecordingLayer = ServerAnalytics.Default.pipe(
      Layer.provide(
        Layer.mergeAll(
          Layer.succeed(AnalyticsEventDelivery, {
            send: (message) => Effect.sync(() => void recorded.push(message)),
          }),
          Layer.succeed(ServerAnalyticsDeployment, {
            environment: "preview",
            serviceName: "workspace-test",
            serviceNamespace: "deskohub-test",
          }),
          WorkspaceServerEventRequestContextLayer
        )
      ),
      Layer.provideMerge(previewHost)
    );

    await Effect.runPromise(
      Effect.flatMap(ServerAnalytics, (analytics) =>
        Effect.all([
          analytics.capture(makeVisitorEvent("consented explicit")),
          analytics.capture(makeRecordEvent("record explicit")),
        ])
      ).pipe(
        Effect.provideService(
          CurrentWorkspaceRequestHeaders,
          consentedVisitorHeaders
        ),
        Effect.provide(explicitRecordingLayer)
      )
    );

    await Effect.runPromise(
      Effect.flatMap(ServerAnalytics, (analytics) =>
        analytics.capture(makeVisitorEvent("declined explicit"))
      ).pipe(
        Effect.provideService(
          CurrentWorkspaceRequestHeaders,
          declinedVisitorHeaders
        ),
        Effect.provide(explicitRecordingLayer)
      )
    );

    expect(
      recorded.map(({ event, distinctId }) => [event, distinctId])
    ).toEqual([
      ["consented explicit", "synthetic-browser-id"],
      ["record explicit", "record:record explicit"],
    ]);

    // 2. Ordinary host preserves visitor consent gating.
    const warm = await warmOrdinarySyntheticClient();
    await captureThroughWorkspace(
      makeVisitorEvent("ordinary consented"),
      Layer.empty,
      consentedVisitorHeaders
    );
    await captureThroughWorkspace(
      makeVisitorEvent("ordinary declined"),
      Layer.empty,
      declinedVisitorHeaders
    );
    expect(
      warm.captured.map(({ event, distinctId }) => [event, distinctId])
    ).toEqual([["ordinary consented", "synthetic-browser-id"]]);

    // 3. Installed preview still validates visitor consent cookies (logging the
    // privacy-preserving reason code) while discarding delivery to PostHog.
    const warnings: unknown[] = [];
    await Effect.runPromise(
      Effect.flatMap(ServerAnalytics, (analytics) =>
        analytics.capture(makeVisitorEvent("preview malformed consent"))
      ).pipe(
        Effect.provideService(
          CurrentWorkspaceRequestHeaders,
          malformedConsentHeaders
        ),
        Effect.provide(
          Layer.mergeAll(
            WorkspaceServerAnalyticsLayer,
            Logger.layer([
              Logger.make(({ logLevel, message }) => {
                if (logLevel === "Warn") warnings.push(message);
              }),
            ])
          ).pipe(Layer.provideMerge(previewHost))
        )
      )
    );

    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toContainEqual({
      reasons: ["invalid_category_type"],
    });
    expect(JSON.stringify(warnings)).not.toContain("synthetic-browser-id");
    expect(warm.captured.map(({ event }) => event)).toEqual([
      "ordinary consented",
    ]);
  });

  test("never delivers preview events to a warm PostHog SDK capture client across nested Effect.provide and interleaved ordinary flushes", async () => {
    const batches: {
      readonly url: string;
      readonly events: readonly string[];
    }[] = [];
    const client = new PostHog("phc_synthetic", {
      host: "https://ingest.posthog.example",
      disableCompression: true,
      fetch: async (url, options) => {
        const parsed: {
          readonly batch?: readonly { readonly event: string }[];
        } = JSON.parse(String(options?.body));
        batches.push({
          url: String(url),
          events: (parsed.batch ?? []).map(({ event }) => event),
        });
        return Response.json({ results: {} });
      },
    });
    const apiRuntime = runtimeFor(1878, "api");
    const previewProviders = previewExternalProviders({
      binding: bindingFor(apiRuntime),
      role: "api",
    });

    try {
      // Warm the process capture client through the ordinary delivery layer.
      await Effect.runPromise(
        Effect.flatMap(AnalyticsEventDelivery, () => Effect.void).pipe(
          Effect.provide(AnalyticsEventDelivery.layer(() => client))
        )
      );

      // 1. Ordinary capture + flush delivers through the warmed PostHog client.
      await captureThroughWorkspace(makeRecordEvent("ordinary sdk first"));
      await Effect.runPromise(flushServerAnalytics);
      expect(batches).toEqual([
        {
          url: "https://ingest.posthog.example/i/v1/analytics/events",
          events: ["ordinary sdk first"],
        },
      ]);

      // 2. Installed previews provided via outer fiber context never queue or flush.
      const captureAndFlush = Effect.flatMap(ServerAnalytics, (analytics) =>
        analytics.capture(makeRecordEvent("preview sdk discarded"))
      ).pipe(
        Effect.andThen(flushServerAnalytics),
        Effect.provide(WorkspaceServerAnalyticsLayer)
      );
      const installedHosts: readonly Layer.Layer<never>[] = [
        previewProviders,
        previewExternalProviders(undefined),
        malformedProviders(),
        previewTaskPublication(undefined),
        forgedUndefinedPublication(),
      ];
      for (const marker of installedHosts) {
        await Effect.runPromise(captureAndFlush.pipe(Effect.provide(marker)));
      }

      expect(batches).toHaveLength(1);

      // 3. Subsequent ordinary capture still delivers only ordinary events.
      await captureThroughWorkspace(makeRecordEvent("ordinary sdk second"));
      await Effect.runPromise(flushServerAnalytics);
      expect(batches).toEqual([
        {
          url: "https://ingest.posthog.example/i/v1/analytics/events",
          events: ["ordinary sdk first"],
        },
        {
          url: "https://ingest.posthog.example/i/v1/analytics/events",
          events: ["ordinary sdk second"],
        },
      ]);
    } finally {
      await client.shutdown();
    }
  });
});
