import type { PostHogFeatureFlagOverrides } from "@deskohub/analytics-posthog/feature-flags";
import {
  type PostHogFeatureFlagDefinitions,
  postHogFeatureFlags,
} from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Schema } from "effect";
import { createFeatureFlagOverridesSchemas } from "../../../shared/env/feature-flag-overrides.schema";

/** Override schemas over the generated contract's flags. */
export const {
  contractFeatureFlagOverridesSchema,
  postHogFeatureFlagOverrideEnvironmentSchema,
} = createFeatureFlagOverridesSchemas(postHogFeatureFlags.keys);

type ConfiguredFeatureFlagOverrides = NonNullable<
  (typeof postHogFeatureFlagOverrideEnvironmentSchema.Type)["POSTHOG_FEATURE_FLAG_OVERRIDES"]
>;

const postHogFeatureFlagKeySet = new Set<string>(postHogFeatureFlags.keys);
const decodeContractFeatureFlagOverrides = Schema.decodeUnknownSync(
  contractFeatureFlagOverridesSchema
);

/**
 * Narrows deployment-configured overrides to this build's generated contract.
 * The shared preview value can name flags that a branch has not synchronized
 * yet, so unknown keys and their unvalidated values are dropped with a warning
 * that names only the keys.
 * Production never reaches this with a map because environment validation
 * rejects every non-empty override map there.
 */
export const resolveFeatureFlagOverrides = (
  configuredOverrides: ConfiguredFeatureFlagOverrides | undefined
): PostHogFeatureFlagOverrides<PostHogFeatureFlagDefinitions> | undefined => {
  if (configuredOverrides === undefined) return undefined;

  const unknownKeys = Object.keys(configuredOverrides).filter(
    (key) => !postHogFeatureFlagKeySet.has(key)
  );
  if (unknownKeys.length > 0) {
    console.warn(
      `Ignoring PostHog feature flag overrides for keys missing from the generated contract: ${unknownKeys.join(", ")}`
    );
  }

  const overrides = decodeContractFeatureFlagOverrides(configuredOverrides);
  return Object.keys(overrides).length === 0 ? undefined : overrides;
};
