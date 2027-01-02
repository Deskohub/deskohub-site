import { Effect, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import { WorkspaceDatabase } from "../db/database.service";
import { PersonAnonymisationRequests } from "../features/account/backend/person-anonymisation-requests.repository";
import { PersonAnonymisationWorker } from "../features/account/backend/person-anonymisation-worker";
import { StandaloneFeatureFlagSourcesLayer } from "../features/feature-flags/backend/standalone-feature-flag-sources";
import { AnalyticsConsentLedger } from "../features/legal/backend/analytics-consent-ledger";
import { PostHogPersonPrivacyConfig } from "../shared/backend/config/posthog-person-privacy.config";
import { deploymentStageConfig } from "../shared/deployment/deployment-stage.config";
import { previewHostConfiguration } from "../shared/preview-host-configuration";

/**
 * Only production may reach PostHog's persons. A preview or nightly database
 * can be a copy of production's, whose requests and consent are out of date,
 * so a key that reaches one by mistake must stay unused.
 */
const ProductionPersonPrivacyConfig = Layer.unwrap(
  Effect.gen(function* () {
    const installedPreview =
      previewHostConfiguration(yield* Effect.context<never>()) !== undefined;
    const stage = yield* Effect.option(deploymentStageConfig);
    return !installedPreview && Option.contains(stage, "production")
      ? PostHogPersonPrivacyConfig.Default
      : Layer.succeed(PostHogPersonPrivacyConfig, { persons: Option.none() });
  })
);

/**
 * The scheduler worker's anonymisation over the deployment's database and
 * PostHog. It reads its config when it is built, so build it per run.
 */
export const WorkerPersonAnonymisationLive =
  PersonAnonymisationWorker.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        PersonAnonymisationRequests.Default,
        AnalyticsConsentLedger.Default.pipe(
          Layer.provide(StandaloneFeatureFlagSourcesLayer)
        ),
        ProductionPersonPrivacyConfig,
        FetchHttpClient.layer
      )
    ),
    Layer.provide(WorkspaceDatabase.Default)
  );
