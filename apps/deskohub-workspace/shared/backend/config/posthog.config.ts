import { resolveFeatureFlagOverrides } from "@deskohub/workspace-backend/features/feature-flags/backend/feature-flag-overrides";
import type { PostHogRuntimeConfig } from "@deskohub/workspace-backend/shared/backend/config/posthog.config";
import { env } from "@/env";

/**
 * The Next.js server's PostHog settings from its validated environment, for
 * code that needs them synchronously, such as the root layout. Backend
 * layers read the same variables through `Config` when built.
 */
export const postHogRuntimeConfig: PostHogRuntimeConfig = {
  environment: env.VERCEL_ENV,
  featureFlagOverrides: resolveFeatureFlagOverrides(
    env.POSTHOG_FEATURE_FLAG_OVERRIDES
  ),
  ingestHost: env.POSTHOG_INGEST_HOST,
  projectToken: env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN,
  serviceName: env.POSTHOG_SERVICE_NAME,
  serviceNamespace: env.POSTHOG_SERVICE_NAMESPACE,
};
