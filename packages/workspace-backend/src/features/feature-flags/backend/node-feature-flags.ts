import { makePostHogNodeFeatureFlagService } from "@deskohub/analytics-posthog/feature-flags/node";
import { postHogFeatureFlags } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import type { PostHogRuntimeConfig } from "../../../shared/backend/config/posthog.config";

/** The contract's flags evaluated remotely by the deployment's PostHog project. */
export const makeWorkspaceNodeFeatureFlags = ({
  featureFlagOverrides,
  ingestHost,
  projectToken,
}: PostHogRuntimeConfig) =>
  makePostHogNodeFeatureFlagService(postHogFeatureFlags, {
    clientOptions: {
      featureFlagsRequestTimeoutMs: 2_000,
      host: ingestHost,
    },
    defaultEvaluationOptions: { disableGeoip: true },
    featureFlagOverrides,
    projectToken,
  });

/** The remote flag evaluation of the deployment's PostHog project. */
export type WorkspaceNodeFeatureFlags = ReturnType<
  typeof makeWorkspaceNodeFeatureFlags
>;
