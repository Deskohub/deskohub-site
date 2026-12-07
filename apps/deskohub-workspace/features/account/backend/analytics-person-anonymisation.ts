import { AnalyticsPersonAnonymisation as Anonymisation } from "@deskohub/workspace-backend/features/account/backend/analytics-person-anonymisation";
import { Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { AnalyticsConsentLedger } from "@/features/legal/backend/analytics-consent-ledger";
import { PostHogPersonPrivacyConfig } from "@/shared/backend/config/posthog-person-privacy.config";
import { runWorkspaceEffectAfterResponse } from "@/shared/backend/workspace-effect";

export class AnalyticsPersonAnonymisation extends Anonymisation {
  /** Deletes the person after the website's response is sent. */
  static Default = Anonymisation.afterResponse(runWorkspaceEffectAfterResponse);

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
