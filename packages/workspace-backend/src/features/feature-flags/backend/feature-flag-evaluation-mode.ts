import { loadPostHogFeatureFlagDefinitions } from "@deskohub/analytics-posthog/feature-flags/management";
import type { PostHogFeatureFlagKey } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { postHogFeatureFlagSnapshot } from "@deskohub/workspace-domain/features/feature-flags/generated/flag-snapshot";
import { Effect, Option } from "effect";
import type { PostHogManagementConnection } from "../../../shared/backend/config/posthog.config";
import {
  type AccountFlagTargets,
  type ConstantFeatureFlagValues,
  makeFeatureFlagClassifier,
} from "./feature-flag-classification";
import type { WorkspaceFeatureFlagConstancy } from "./workspace-feature-flag.service";

/** The deployment settings flag classification reads. */
export interface WorkspaceFeatureFlagSettings {
  readonly environment: string;
  readonly overrides: ConstantFeatureFlagValues;
  /** Where flag definitions come from; none without management configuration. */
  readonly management: Option.Option<PostHogManagementConnection>;
}

/**
 * The constant flags, and whether any classification backs them. Without
 * management configuration every flag but the overrides is decided per
 * request; that counts as classified, since nothing failed.
 */
export interface WorkspaceFeatureFlagClassification {
  readonly accountTargets?: AccountFlagTargets;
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
    classify: Effect.Effect<WorkspaceFeatureFlagClassification>
  ) => Promise<WorkspaceFeatureFlagClassification>;
}

/** A classifier over the workspace's committed definitions snapshot. */
export const makeWorkspaceFeatureFlagClassifier = () =>
  makeFeatureFlagClassifier({
    snapshot: postHogFeatureFlagSnapshot,
  });

/** Remembers this process's last complete classification across refreshes. */
const classifyFeatureFlags = makeWorkspaceFeatureFlagClassifier();

const loadDefinitions = (connection: PostHogManagementConnection) =>
  Effect.suspend(() => loadPostHogFeatureFlagDefinitions(connection));

/** Classifies the workspace's flags through the runtime's cache. */
export function classifyWorkspaceFeatureFlags(
  cache: WorkspaceFeatureFlagClassificationCache,
  { management, overrides }: WorkspaceFeatureFlagSettings,
  classify = classifyFeatureFlags
): Promise<WorkspaceFeatureFlagClassification> {
  if (Option.isNone(management))
    return cache.unconfigured({ classified: true, values: overrides });

  return cache.configured(
    classify({
      definitions: loadDefinitions(management.value),
      overrides,
    }).pipe(
      // Only constants and fingerprints may cross the runtime cache boundary.
      Effect.map(({ source, values, accountTargets }) => ({
        classified: source !== "none",
        values,
        ...(accountTargets && { accountTargets }),
      }))
    )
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
)(function* (
  key: PostHogFeatureFlagKey,
  { environment, management, overrides }: WorkspaceFeatureFlagSettings
) {
  const override = overrides[key];
  if (override !== undefined) return Option.some(override);
  if (environment !== "production") return Option.none<boolean>();

  if (Option.isNone(management))
    return yield* Effect.fail("configuration-unavailable" as const);
  const definitions = yield* loadDefinitions(management.value);
  return Option.fromNullishOr(
    definitions.find((flag) => flag.key === key)?.constantEnabledValue
  );
});
