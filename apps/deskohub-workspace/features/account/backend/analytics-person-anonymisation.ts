import "server-only";

import { AnalyticsPersonAnonymisation as Anonymisation } from "@deskohub/workspace-backend/features/account/backend/analytics-person-anonymisation";
import { Effect, Layer } from "effect";
import { FetchHttpClient } from "effect/http";
import { AnalyticsConsentLedger } from "@/features/legal/backend/analytics-consent-ledger";
import { PostHogPersonPrivacyConfig } from "@/shared/backend/config/posthog-person-privacy.config";
import { runWorkspaceEffectAfterResponse } from "@/shared/backend/workspace-effect";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";

/**
 * Installed PR previews run over synthetic, isolated installations that have
 * no ordinary PostHog person profiles. Any request registered by
 * `runWithPreviewFrontendRequest`—active or already closed or invalidated—must
 * stay non-external instead of constructing ordinary database, privacy config,
 * HTTP, or after-response services.
 */
export const hasInstalledPreviewWithoutPersonAnonymisation = (): boolean =>
  currentPreviewFrontendRequest() !== undefined;

const installedPreviewAnonymisation = Layer.succeed(Anonymisation, {
  anonymiseDeletedAccount: () => Effect.void,
  anonymiseWithdrawnAccount: () => Effect.void,
});

export class AnalyticsPersonAnonymisation extends Anonymisation {
  /** Deletes the person after the website's response is sent. */
  static Default = Anonymisation.afterResponse(runWorkspaceEffectAfterResponse);

  /**
   * Deletes the person after the website's response in ordinary requests, and
   * stays non-external inside any installed preview request scope.
   */
  static Live: Layer.Layer<Anonymisation> = Layer.fresh(
    Layer.unwrap(
      Effect.sync(() =>
        hasInstalledPreviewWithoutPersonAnonymisation()
          ? installedPreviewAnonymisation
          : AnalyticsPersonAnonymisation.Default.pipe(
              Layer.provide(
                Layer.mergeAll(
                  PostHogPersonPrivacyConfig.Default,
                  AnalyticsConsentLedger.Live,
                  FetchHttpClient.layer
                )
              )
            )
      )
    )
  );
}
