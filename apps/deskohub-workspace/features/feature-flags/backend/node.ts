import "server-only";

import { makePostHogNodeFeatureFlagService } from "@deskohub/analytics-posthog/feature-flags/node";
import { postHogFeatureFlags } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { postHogRuntimeConfig } from "@/shared/backend/config/posthog.config";

export const nodeFeatureFlags = makePostHogNodeFeatureFlagService(
  postHogFeatureFlags,
  {
    clientOptions: {
      featureFlagsRequestTimeoutMs: 2_000,
      host: postHogRuntimeConfig.ingestHost,
    },
    defaultEvaluationOptions: { disableGeoip: true },
    featureFlagOverrides: postHogRuntimeConfig.featureFlagOverrides,
    projectToken: postHogRuntimeConfig.projectToken,
  }
);
