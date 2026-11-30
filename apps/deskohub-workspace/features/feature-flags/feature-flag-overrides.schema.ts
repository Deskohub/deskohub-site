import { createFeatureFlagOverridesSchemas } from "@deskohub/workspace-backend/shared/env/feature-flag-overrides.schema";
import { postHogFeatureFlags } from "./generated/contract";

const featureFlagOverridesSchemas = createFeatureFlagOverridesSchemas(
  postHogFeatureFlags.keys
);

export const {
  contractFeatureFlagOverridesSchema,
  postHogFeatureFlagOverrideEnvironmentSchema,
} = featureFlagOverridesSchemas;

export type ConfiguredFeatureFlagOverrides =
  typeof featureFlagOverridesSchemas.configuredFeatureFlagOverridesSchema.Type;
