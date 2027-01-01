import "server-only";
import { postHogFeatureFlags } from "@deskohub/workspace-domain/features/feature-flags/generated/contract";
import { postHogRuntimeConfig } from "@/shared/backend/config/posthog.config";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";

/**
 * An installed website fixes the whole selection before prerender. Keep
 * expired requests and missing choices closed, even on a warm server.
 * Only ordinary requests may consult the shared flag sources.
 */
export const installedReleaseChoices = () => {
  const request = currentPreviewFrontendRequest();
  if (!request) return;
  const choices = request.isActive()
    ? postHogRuntimeConfig.featureFlagOverrides
    : undefined;
  return Object.fromEntries(
    postHogFeatureFlags.keys.map((key) => [key, choices?.[key] === true])
  );
};
