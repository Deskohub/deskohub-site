import "@/shared/testing/workspace-test-env";

import { beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import type { PostHogFeatureFlagOverrides } from "@deskohub/analytics-posthog/feature-flags";
import type { PostHogFeatureFlagDefinition } from "@deskohub/analytics-posthog/feature-flags/management";
import type { PostHogFeatureFlagDefinitions } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Data, Effect } from "effect";
import { recordNextCache } from "@/shared/testing/next-cache-recorder.test-utils";

class SyntheticDefinitionsError extends Data.TaggedError(
  "SyntheticDefinitionsError"
)<{ readonly message: string; readonly cause?: unknown }> {}

type PostHogEnv = {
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

const management = await import(
  "@deskohub/analytics-posthog/feature-flags/management"
);
mock.module("@deskohub/analytics-posthog/feature-flags/management", () => ({
  ...management,
  loadPostHogFeatureFlagDefinitions,
}));
mock.module("@/env", () => ({ backendEnv: env, env }));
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
