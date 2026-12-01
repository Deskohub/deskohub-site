import { loadPostHogFeatureFlagDefinitions } from "@deskohub/analytics-posthog/feature-flags/management";
import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Effect, Option } from "effect";
import { env } from "@/env";
import { postHogRuntimeConfig } from "@/shared/backend/config/posthog.config";
import { postHogFeatureFlagSnapshot } from "../generated/flag-snapshot";
import {
  type ConstantFeatureFlagValues,
  makeFeatureFlagClassifier,
} from "./feature-flag-classification";
import type { WorkspaceFeatureFlagConstancy } from "./workspace-feature-flag.service";

/**
 * The constant flags, and whether any classification backs them. Without
 * management configuration every flag but the overrides is decided per
 * request; that counts as classified, since nothing failed.
 */
export interface WorkspaceFeatureFlagClassification {
  readonly classified: boolean;
  readonly values: ConstantFeatureFlagValues;
}

/**
 * How a runtime caches the classification. The Next.js server shares it
 * through a `"use cache"` function; other runtimes provide their own.
 */
export interface WorkspaceFeatureFlagClassificationCache {
  /** Caches the override-only classification used without management configuration. */
  readonly unconfigured: (
    classification: WorkspaceFeatureFlagClassification
  ) => Promise<WorkspaceFeatureFlagClassification>;
  /** Shares the live classification, reporting whether any source backed it. */
  readonly configured: (
    classify: Effect.Effect<FeatureFlagClassificationOutcome>
  ) => Promise<WorkspaceFeatureFlagClassification>;
}

type FeatureFlagClassificationOutcome = Effect.Success<
  ReturnType<typeof classifyFeatureFlags>
>;

/** Remembers this process's last complete classification across refreshes. */
const classifyFeatureFlags = makeFeatureFlagClassifier({
  snapshot: postHogFeatureFlagSnapshot,
});

/** Classifies the workspace's flags through the runtime's cache. */
export function classifyWorkspaceFeatureFlags(
  cache: WorkspaceFeatureFlagClassificationCache
): Promise<WorkspaceFeatureFlagClassification> {
  const overrides = postHogRuntimeConfig.featureFlagOverrides ?? {};
  const apiKey = env.POSTHOG_API_KEY;
  const host = env.POSTHOG_API_HOST;
  const projectId = env.POSTHOG_PROJECT_ID;
  if (!(apiKey && host && projectId))
    return cache.unconfigured({ classified: true, values: overrides });

  return cache.configured(
    classifyFeatureFlags({
      definitions: Effect.suspend(() =>
        loadPostHogFeatureFlagDefinitions({
          apiKey,
          host: new URL(host),
          projectId,
        })
      ),
      overrides,
    })
  );
}

/** The flag evaluation modes read from one runtime's classification. */
export const makeWorkspaceFeatureFlagEvaluationMode = (
  classify: () => Promise<WorkspaceFeatureFlagClassification>
) => ({
  /** Returns the requested values only when every requested flag is constant. */
  globalValues: async (
    keys: readonly PostHogFeatureFlagKey[]
  ): Promise<ConstantFeatureFlagValues | undefined> => {
    const { values } = await classify();
    if (!keys.every((key) => Object.hasOwn(values, key))) return undefined;

    return Object.fromEntries(keys.map((key) => [key, values[key]]));
  },
  globalValue: async (key: PostHogFeatureFlagKey) =>
    (await classify()).values[key],
  constancy: async (
    key: PostHogFeatureFlagKey
  ): Promise<WorkspaceFeatureFlagConstancy> => {
    const { classified, values } = await classify();
    const value = values[key];
    if (value !== undefined) return { kind: "constant", value };
    return classified ? { kind: "per-request" } : { kind: "unclassified" };
  },
});

/** A live constant for an unattended side effect, without snapshot fallback. */
export const readLiveWorkspaceFeatureFlagConstantValue = Effect.fn(
  "readLiveWorkspaceFeatureFlagConstantValue"
)(function* (key: PostHogFeatureFlagKey) {
  const override = postHogRuntimeConfig.featureFlagOverrides?.[key];
  if (override !== undefined) return Option.some(override);
  if (env.VERCEL_ENV !== "production") return Option.none<boolean>();

  const {
    POSTHOG_API_KEY: apiKey,
    POSTHOG_API_HOST: host,
    POSTHOG_PROJECT_ID: projectId,
  } = env;
  if (!(apiKey && host && projectId))
    return yield* Effect.fail("configuration-unavailable" as const);
  const definitions = yield* loadPostHogFeatureFlagDefinitions({
    apiKey,
    host: new URL(host),
    projectId,
  });
  return Option.fromNullishOr(
    definitions.find((flag) => flag.key === key)?.constantEnabledValue
  );
});
