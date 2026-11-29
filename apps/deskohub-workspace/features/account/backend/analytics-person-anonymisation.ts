import { AnalyticsPersonAnonymisation as Anonymisation } from "@deskohub/workspace-backend/features/account/backend/analytics-person-anonymisation";
import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { AnalyticsConsentLedger } from "@/features/legal/backend/analytics-consent-ledger";
import { PostHogPersonPrivacyConfig } from "@/shared/backend/config/posthog-person-privacy.config";
import { runWorkspaceEffectAfterResponse } from "@/shared/backend/workspace-effect";

/**
 * The website's PostHog person anonymisation: the deletion runs after the
 * response, which `after` keeps alive.
 */
export class AnalyticsPersonAnonymisation extends Anonymisation {
  static Default = this.make(runWorkspaceEffectAfterResponse);

  static Live = this.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        PostHogPersonPrivacyConfig.Default,
        AnalyticsConsentLedger.Live,
        FetchHttpClient.layer
      )
    )
  );
}
