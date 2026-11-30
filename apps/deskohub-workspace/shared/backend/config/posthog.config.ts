import type { PostHogFeatureFlagOverrides } from "@deskohub/analytics-posthog/feature-flags";
import type { PostHogFeatureFlagDefinitions } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { Context, Layer } from "effect";
import { env } from "@/env";
import { resolveFeatureFlagOverrides } from "@/features/feature-flags/feature-flag-overrides";

export interface PostHogRuntimeConfigObj {
  readonly environment: string;
  readonly featureFlagOverrides?: PostHogFeatureFlagOverrides<PostHogFeatureFlagDefinitions>;
  readonly ingestHost: string;
  readonly projectToken?: string;
  readonly serviceName: string;
  readonly serviceNamespace: string;
}

export const postHogRuntimeConfig: PostHogRuntimeConfigObj = {
  environment: env.VERCEL_ENV,
  featureFlagOverrides: resolveFeatureFlagOverrides(
    env.POSTHOG_FEATURE_FLAG_OVERRIDES
  ),
  ingestHost: env.POSTHOG_INGEST_HOST,
  projectToken: env.NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN,
  serviceName: env.POSTHOG_SERVICE_NAME,
  serviceNamespace: env.POSTHOG_SERVICE_NAMESPACE,
};

export class PostHogRuntimeConfig extends Context.Service<
  PostHogRuntimeConfig,
  PostHogRuntimeConfigObj
>()("@deskohub-workspace/analytics/PostHogRuntimeConfig") {
  static Default = Layer.succeed(this, postHogRuntimeConfig);
}
