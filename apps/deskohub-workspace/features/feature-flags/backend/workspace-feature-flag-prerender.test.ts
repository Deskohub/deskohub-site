import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { PostHogFeatureFlagOverrides } from "@deskohub/analytics-posthog/feature-flags";
import type { PostHogFeatureFlagDefinition } from "@deskohub/analytics-posthog/feature-flags/management";
import { PostHogDistinctId } from "@deskohub/analytics-posthog/identifiers";
import {
  type PostHogFeatureFlagDefinitions,
  postHogFeatureFlags,
} from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Data, Effect, Option, Predicate, type Schema } from "effect";
import { TestClock } from "effect/testing";
import { recordNextCache } from "@/shared/testing/next-cache-recorder.test-utils";
import { withInstantSleeps } from "@/shared/testing/workspace-test-clock.test-utils";

class SyntheticDefinitionsError extends Data.TaggedError(
  "SyntheticDefinitionsError"
)<{ readonly message: string; readonly cause?: unknown }> {}

type PostHogEnv = {
  WORKSPACE_RUNTIME_HOST?: "vercel" | "container";
  VERCEL_ENV?: "production" | "preview" | "development";
  VERCEL_DEPLOYMENT_ID?: string;
  POSTHOG_API_HOST: string | undefined;
  POSTHOG_API_KEY: string | undefined;
  POSTHOG_PROJECT_ID: string | undefined;
};
type PostHogRuntimeConfig = {
  featureFlagOverrides:
    | PostHogFeatureFlagOverrides<PostHogFeatureFlagDefinitions>
    | undefined;
};

const env: PostHogEnv = {
  POSTHOG_API_HOST: undefined,
  POSTHOG_API_KEY: undefined,
  POSTHOG_PROJECT_ID: undefined,
};
const postHogRuntimeConfig: PostHogRuntimeConfig = {
  featureFlagOverrides: undefined,
};
let definitions: readonly PostHogFeatureFlagDefinition[] = [];
let definitionsUnavailable = false;

const loadPostHogFeatureFlagDefinitions = mock(() =>
  definitionsUnavailable
    ? Effect.fail(
        new SyntheticDefinitionsError({
          message: "Synthetic definitions unavailable",
        })
      )
    : Effect.succeed(definitions)
);
const nextCache = recordNextCache();
const evaluateFlags = mock(() =>
  Effect.fail(new Error("Unexpected whole-snapshot evaluation"))
);
const isEnabled = mock(() =>
  Effect.fail(new Error("Unexpected SDK evaluation"))
);
const getCurrentFeatureFlagAudience = mock(() =>
  Effect.fail(new Error("Unexpected request subject lookup"))
);

const card = "saved_payment_methods";
const globalDefinitions = (enabled: boolean) =>
  postHogFeatureFlags.keys.map((key) => ({
    key,
    constantEnabledValue: key === card && enabled,
    variants: [],
    payloads: { private: "synthetic-payload" },
  }));
const regional = new Map<string, Schema.Json>();
const get = mock(async (id: string) => regional.get(id));
const set = mock(async (id: string, value: Schema.Json, _ttl: number) => {
  regional.set(id, structuredClone(value));
});
const vercel = await import("@vercel/functions");
mock.module("@vercel/functions", () => ({
  ...vercel,
  getCache: ({ namespace }: { namespace?: string } = {}) => ({
    get: (key: string) => get(`${namespace}/${key}`),
    set: (key: string, data: Schema.Json, options: { ttl: number }) =>
      set(`${namespace}/${key}`, data, options.ttl),
  }),
}));

const management = await import(
  "@deskohub/analytics-posthog/feature-flags/management"
);
mock.module("@deskohub/analytics-posthog/feature-flags/management", () => ({
  ...management,
  loadPostHogFeatureFlagDefinitions,
}));
mock.module("@/env", () => ({ env }));
mock.module("@/shared/backend/config/posthog.config", () => ({
  postHogRuntimeConfig,
}));
mock.module("next/cache", () => nextCache.module);
mock.module("@/features/feature-flags/backend/node", () => ({
  nodeFeatureFlags: { evaluateFlags, isEnabled },
}));
mock.module("@/features/feature-flags/backend/subject", () => ({
  getCurrentFeatureFlagAudience,
  workspaceReleaseSubject: {
    distinctId: "synthetic-release",
    sendFeatureFlagEvents: false,
  },
}));

const { WorkspaceFeatureFlagService } = await import(
  "./workspace-feature-flag.service"
);

const makeDefinition = (
  constantEnabledValue: boolean
): PostHogFeatureFlagDefinition => ({
  constantEnabledValue,
  key: "discount_codes",
  payloads: {},
  variants: [],
});

const readFlag = () =>
  Effect.gen(function* () {
    const featureFlags = yield* WorkspaceFeatureFlagService;
    return yield* featureFlags.isEnabled("discount_codes");
  }).pipe(
    Effect.provide(WorkspaceFeatureFlagService.Default),
    Effect.runPromise
  );

const expectNoRequestDependentEvaluation = () => {
  expect(evaluateFlags).not.toHaveBeenCalled();
  expect(isEnabled).not.toHaveBeenCalled();
  expect(getCurrentFeatureFlagAudience).not.toHaveBeenCalled();
};

describe("WorkspaceFeatureFlagService prerender evaluation", () => {
  beforeEach(() => {
    delete env.VERCEL_ENV;
    delete env.VERCEL_DEPLOYMENT_ID;
    delete env.WORKSPACE_RUNTIME_HOST;
    definitions = [];
    definitionsUnavailable = false;
    env.POSTHOG_API_HOST = undefined;
    env.POSTHOG_API_KEY = undefined;
    env.POSTHOG_PROJECT_ID = undefined;
    postHogRuntimeConfig.featureFlagOverrides = undefined;
    loadPostHogFeatureFlagDefinitions.mockClear();
    nextCache.clear();
    evaluateFlags.mockClear();
    isEnabled.mockClear();
    getCurrentFeatureFlagAudience.mockClear();
  });

  test.each([true, false])(
    "uses a constant %s management definition without request-dependent evaluation",
    async (enabled) => {
      definitions = [makeDefinition(enabled)];
      env.POSTHOG_API_HOST = "https://posthog.example";
      env.POSTHOG_API_KEY = "synthetic-management-key";
      env.POSTHOG_PROJECT_ID = "synthetic-project";

      await expect(readFlag()).resolves.toBe(enabled);

      expect(loadPostHogFeatureFlagDefinitions).toHaveBeenCalledTimes(1);
      expect(nextCache.calls).toEqual([{ cacheLife: "publicContent" }]);
      expectNoRequestDependentEvaluation();
    }
  );

  test("uses a true preview override over a constant false management definition", async () => {
    definitions = [makeDefinition(false)];
    env.POSTHOG_API_HOST = "https://posthog.example";
    env.POSTHOG_API_KEY = "synthetic-management-key";
    env.POSTHOG_PROJECT_ID = "synthetic-project";
    postHogRuntimeConfig.featureFlagOverrides = { discount_codes: true };

    await expect(readFlag()).resolves.toBe(true);

    expect(loadPostHogFeatureFlagDefinitions).toHaveBeenCalledTimes(1);
    expect(nextCache.calls).toEqual([{ cacheLife: "publicContent" }]);
    expectNoRequestDependentEvaluation();
  });

  test.each([true, false])(
    "uses a preview %s override without management configuration or request-dependent evaluation",
    async (enabled) => {
      postHogRuntimeConfig.featureFlagOverrides = { discount_codes: enabled };

      await expect(readFlag()).resolves.toBe(enabled);

      expect(loadPostHogFeatureFlagDefinitions).not.toHaveBeenCalled();
      expect(nextCache.calls).toEqual([{ cacheLife: "publicContent" }]);
      expectNoRequestDependentEvaluation();
    }
  );

  test("keeps the overrides, shared for the full lifetime, while the management definitions are unavailable", async () => {
    definitionsUnavailable = true;
    env.POSTHOG_API_HOST = "https://posthog.example";
    env.POSTHOG_API_KEY = "synthetic-management-key";
    env.POSTHOG_PROJECT_ID = "synthetic-project";
    postHogRuntimeConfig.featureFlagOverrides = { discount_codes: true };
    const warn = spyOn(console, "warn").mockImplementation(() => undefined);

    try {
      await expect(readFlag()).resolves.toBe(true);
    } finally {
      warn.mockRestore();
    }

    expect(loadPostHogFeatureFlagDefinitions).toHaveBeenCalledTimes(1);
    expect(nextCache.calls).toEqual([{ cacheLife: "publicContent" }]);
    expectNoRequestDependentEvaluation();
  });
});

const {
  classifyNextWorkspaceFeatureFlags: classify,
  readLiveWorkspaceFeatureFlagConstantValue: live,
} = await import("./feature-flag-evaluation-mode.server");
const { shareGlobalFeatureFlags } = await import("./global-flag-cache.server");
const { loadGlobalRelease } = await import("./global-release.server");
const flags = (enabled: boolean) => ({
  accountTargets: {},
  constants: Object.fromEntries(
    globalDefinitions(enabled).map(({ key, constantEnabledValue }) => [
      key,
      constantEnabledValue,
    ])
  ),
});
const answer = (enabled: boolean) => Effect.succeed(flags(enabled));

// Each direct call lacks Next's in-process memoization, like a cold server.
describe("production global feature flags", () => {
  beforeEach(() => {
    env.VERCEL_ENV = "production";
    env.WORKSPACE_RUNTIME_HOST = "vercel";
    env.POSTHOG_API_HOST = "https://posthog.example";
    env.VERCEL_DEPLOYMENT_ID = "dpl_synthetic";
    env.POSTHOG_PROJECT_ID = "synthetic-project";
    env.POSTHOG_API_KEY = "synthetic-management-key";
    postHogRuntimeConfig.featureFlagOverrides = undefined;
    definitions = globalDefinitions(true);
    definitionsUnavailable = false;
    regional.clear();
    get.mockClear();
    set.mockClear();
    loadPostHogFeatureFlagDefinitions.mockClear();
    nextCache.clear();
  });

  test("a second cold server uses the same confirmed booleans, without payloads or credentials", async () => {
    const first = await classify();
    expect(first.values[card]).toBe(true);
    expect(first.values.cowork_passes).toBe(false);
    const second = await classify();
    expect(second).toEqual(first);
    expect(await readFlag()).toBe(false);
    expectNoRequestDependentEvaluation();
    expect(loadPostHogFeatureFlagDefinitions).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledTimes(1);
    expect(set.mock.calls[0]?.[1]).toEqual({
      readAt: expect.any(Number),
      values: first.values,
    });
    expect(set.mock.calls[0]?.[2]).toBeLessThanOrEqual(60);
    expect(set.mock.calls[0]?.[2]).toBeGreaterThan(0);
    expect(JSON.stringify(set.mock.calls)).not.toContain(env.POSTHOG_API_KEY);
  });

  test("a slow list and a later cache hit spend the original minute, even if the store keeps the entry longer", async () => {
    const fetch = mock(() => answer(false));
    const refresh = shareGlobalFeatureFlags(Effect.suspend(fetch));
    await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(1_000_000);
        const slow = TestClock.adjust("4 seconds").pipe(
          Effect.andThen(answer(true))
        );
        expect(yield* shareGlobalFeatureFlags(slow)).toEqual(flags(true));
        expect(set.mock.calls[0]?.[2]).toBe(56);
        yield* TestClock.adjust("43500 millis");
        expect(yield* refresh).toEqual(flags(true));
        expect(nextCache.calls).toEqual([{ cacheLife: { revalidate: 12 } }]);
        yield* TestClock.adjust("11500 millis");
        expect(yield* refresh).toEqual(flags(true));
        expect(nextCache.calls.at(-1)).toEqual({
          cacheLife: { revalidate: 1 },
        });
        expect(fetch).not.toHaveBeenCalled();
        expect(set).toHaveBeenCalledTimes(1);
        yield* TestClock.adjust("1 second");
        expect(yield* refresh).toEqual(flags(false));
        expect(fetch).toHaveBeenCalledTimes(1);
      }).pipe(Effect.provide(TestClock.layer()))
    );
  });

  test("a list that consumed its entire minute is never published", async () => {
    const slow = TestClock.adjust("60 seconds").pipe(
      Effect.andThen(answer(true))
    );
    await expect(
      Effect.runPromise(
        shareGlobalFeatureFlags(slow).pipe(Effect.provide(TestClock.layer()))
      )
    ).resolves.toEqual(flags(true));
    expect(set).not.toHaveBeenCalled();
  });

  test.each(["miss", "hit"] as const)(
    "a public release uses the original deadline after a regional %s",
    async (result) => {
      const now = performance.now();
      const hit = result === "hit";
      if (hit) {
        const readAt = Math.floor(performance.timeOrigin + now) - 47_500;
        get.mockResolvedValueOnce({ readAt, values: flags(true).constants });
      }
      // The publicContent profile ends the inner classification. Consume
      // it four seconds later so only the outer cap can have this lifetime.
      const clock = spyOn(performance, "now").mockImplementation(() =>
        nextCache.calls.some(
          (call) => "cacheLife" in call && call.cacheLife === "publicContent"
        )
          ? now + 4_100
          : now
      );
      try {
        expect(await loadGlobalRelease(card)).toBe("on");
        expect(nextCache.calls).toEqual([
          ...(hit ? [{ cacheLife: { revalidate: 12 } }] : []),
          { cacheLife: "publicContent" },
          { cacheLife: { revalidate: hit ? 8 : 55 } },
          { cacheLife: "minutes" },
        ]);
        expect(loadPostHogFeatureFlagDefinitions).toHaveBeenCalledTimes(
          hit ? 0 : 1
        );
      } finally {
        clock.mockRestore();
      }
    }
  );

  test("a public release refreshes if the last whole second passes between the nested reads", async () => {
    const now = performance.now();
    const readAt = Math.floor(performance.timeOrigin + now) - 58_500;
    get.mockImplementationOnce(async (id) => {
      const values = flags(true).constants;
      // Another server replaces the entry before the outer refresh.
      // Reusing its answer for a new minute would extend its deadline.
      regional.set(id, { readAt: readAt + 30_000, values });
      return { readAt, values };
    });
    definitions = globalDefinitions(false);
    // The classification is still usable for one second. The outer cache
    // consumes it later, when zero revalidation would break the static shell.
    const clock = spyOn(performance, "now").mockImplementation(() =>
      nextCache.calls.length ? now + 1_000 : now
    );
    try {
      expect(await loadGlobalRelease(card)).toBe("off");
      expect(get).toHaveBeenCalledTimes(1);
      expect(set).not.toHaveBeenCalled();
      expect(nextCache.calls).not.toContainEqual({
        cacheLife: { revalidate: 0 },
      });
      expect(loadPostHogFeatureFlagDefinitions).toHaveBeenCalledTimes(1);
    } finally {
      clock.mockRestore();
    }
  });

  test("shared prices use the remaining flag lifetime without reading the visitor", async () => {
    const { loadSharedPriceList } = await import(
      "@/features/pricing/backend/price-list.server"
    );
    const readAt =
      Math.floor(performance.timeOrigin + performance.now()) - 47_500;
    get.mockImplementation(async () => ({
      readAt,
      values: { ...flags(false).constants, office_page: true },
    }));
    try {
      const { catalog, variesByVisitor } = await loadSharedPriceList("en-US");
      expect(catalog.complete).toBe(true);
      expect(catalog.offerings.some(({ kind }) => kind === "office")).toBe(
        true
      );
      expect(variesByVisitor).toBe(false);
      const shortened = nextCache.calls.filter(
        (call) =>
          "cacheLife" in call &&
          !Predicate.isString(call.cacheLife) &&
          call.cacheLife.revalidate !== undefined &&
          call.cacheLife.revalidate > 0 &&
          call.cacheLife.revalidate <= 12
      );
      expect(shortened.length).toBeGreaterThan(get.mock.calls.length);
      expect(loadPostHogFeatureFlagDefinitions).not.toHaveBeenCalled();
      expectNoRequestDependentEvaluation();
    } finally {
      get.mockImplementation(async (id) => regional.get(id));
    }
  });

  test("invalid, expired, future and partial entries always require a fresh read", async () => {
    const values = flags(true).constants;
    for (const entry of [
      null,
      false,
      "malformed",
      { readAt: 100_001, values },
      { readAt: 39_999, values },
      { readAt: 40_001, values },
      { readAt: 100_000.1, values },
      { readAt: "100000", values },
      { readAt: 100_000, values: { [card]: true } },
      { readAt: 100_000, values: { ...values, [card]: null } },
      { readAt: 100_000, values: { ...values, [card]: "true" } },
      { readAt: 100_000, values: { ...values, extra: true } },
      { readAt: 100_000, values, accountTargets: {} },
    ]) {
      get.mockResolvedValueOnce(entry);
      set.mockClear();
      const read = TestClock.setTime(100_000).pipe(
        Effect.andThen(shareGlobalFeatureFlags(answer(false))),
        Effect.provide(TestClock.layer())
      );
      expect(await Effect.runPromise(read)).toEqual(flags(false));
      expect(set).toHaveBeenCalledTimes(1);
    }
    expect(nextCache.calls).toEqual([]);
  });

  test("a cache outage cannot turn a live result into a fallback", async () => {
    get.mockRejectedValueOnce(new Error("Read unavailable"));
    set.mockRejectedValueOnce(new Error("Write unavailable"));
    expect((await classify()).values[card]).toBe(true);
    expect(regional.size).toBe(0);
    get.mockImplementationOnce(() => {
      throw new Error("Missing context");
    });
    definitions = globalDefinitions(false);
    expect((await classify()).values[card]).toBe(false);
    expect(loadPostHogFeatureFlagDefinitions).toHaveBeenCalledTimes(2);
  });

  test("bounds the wait for a stalled cache read and write", async () => {
    get.mockImplementationOnce(() => new Promise(() => {}));
    set.mockImplementationOnce(() => new Promise(() => {}));
    const result = await Effect.runPromise(
      shareGlobalFeatureFlags(answer(true)).pipe(withInstantSleeps)
    );
    expect(result).toEqual(flags(true));
    expect(get).toHaveBeenCalledTimes(1);
    expect(set).toHaveBeenCalledTimes(1);
  });

  test("unattended payment checks still consult PostHog directly, even on a hit", async () => {
    await classify();
    definitions = globalDefinitions(false);
    expect(await Effect.runPromise(live(card))).toEqual(Option.some(false));
    expect((await classify()).values[card]).toBe(true);
    definitionsUnavailable = true;
    await expect(Effect.runPromise(live(card))).rejects.toThrow();
    expect(loadPostHogFeatureFlagDefinitions).toHaveBeenCalledTimes(3);
    expect(set).toHaveBeenCalledTimes(1);
  });

  test("deployments, hosts and projects never reuse each other's decisions", async () => {
    await classify();
    definitions = globalDefinitions(false);
    env.VERCEL_DEPLOYMENT_ID = "dpl_another";
    expect((await classify()).values[card]).toBe(false);
    env.VERCEL_DEPLOYMENT_ID = "dpl_synthetic";
    env.POSTHOG_API_HOST = "https://posthog.other.example";
    expect((await classify()).values[card]).toBe(false);
    env.POSTHOG_API_HOST = "https://posthog.example";
    env.POSTHOG_PROJECT_ID = "other-project";
    expect((await classify()).values[card]).toBe(false);
    expect(regional.size).toBe(4);
  });

  test("targeted, mixed and incomplete classifications stay local, including account fingerprints", async () => {
    const rest = definitions.filter(({ key }) => key !== card);
    const flag = { key: card, variants: [], payloads: {} };
    definitions = [
      ...rest,
      {
        ...flag,
        exactDistinctIds: [
          PostHogDistinctId.make("workspace-account:synthetic"),
        ],
      },
    ];
    expect((await classify()).accountTargets?.[card]).toHaveLength(1);
    definitions = [...rest, flag];
    expect((await classify()).values[card]).toBeUndefined();
    definitions = rest;
    expect((await classify()).values[card]).toBeUndefined();
    expect(loadPostHogFeatureFlagDefinitions).toHaveBeenCalledTimes(3);
    expect(set).not.toHaveBeenCalled();
  });

  test("does not promote a last-known result when the list fails", async () => {
    const first = await classify();
    regional.clear();
    set.mockClear();
    definitionsUnavailable = true;
    expect(await classify()).toEqual(first);
    expect(set).not.toHaveBeenCalled();
    definitionsUnavailable = false;
    definitions = globalDefinitions(false);
    expect((await classify()).values[card]).toBe(false);
    expect(loadPostHogFeatureFlagDefinitions).toHaveBeenCalledTimes(3);
  });

  test("previews, overrides, and missing configuration bypass regional reads and writes", async () => {
    await classify();
    get.mockClear();
    set.mockClear();
    definitions = globalDefinitions(false);
    env.VERCEL_ENV = "preview";
    expect((await classify()).values[card]).toBe(false);
    postHogRuntimeConfig.featureFlagOverrides = { saved_payment_methods: true };
    expect((await classify()).values[card]).toBe(true);
    env.VERCEL_ENV = "production";
    expect((await classify()).values[card]).toBe(true);
    postHogRuntimeConfig.featureFlagOverrides = undefined;
    env.WORKSPACE_RUNTIME_HOST = "container";
    expect((await classify()).values[card]).toBe(false);
    env.WORKSPACE_RUNTIME_HOST = "vercel";
    delete env.VERCEL_DEPLOYMENT_ID;
    expect((await classify()).values[card]).toBe(false);
    env.VERCEL_DEPLOYMENT_ID = "dpl_synthetic";
    env.POSTHOG_API_KEY = undefined;
    expect((await classify()).values).toEqual({});
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });
});
