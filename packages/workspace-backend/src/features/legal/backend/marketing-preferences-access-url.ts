import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import {
  getMarketingPreferencesAccessUrl,
  getMarketingPreferencesPlaceholderUrl,
} from "@deskohub/workspace-domain/features/legal/marketing-preferences-access-url";
import { Effect } from "effect";
import {
  vercelPreviewProtectionBypassSecretConfig,
  workspaceCallbackOriginConfig,
} from "../../../shared/deployment/workspace-url.config";

/**
 * The link that opens a customer's marketing preferences on the running
 * deployment's origin, carrying its preview protection bypass.
 */
export const getRuntimeMarketingPreferencesAccessUrl = Effect.fn(
  "getRuntimeMarketingPreferencesAccessUrl"
)(function* (token: string, locale?: SupportedLocale) {
  const origin = yield* workspaceCallbackOriginConfig;
  const bypassSecret = yield* vercelPreviewProtectionBypassSecretConfig;
  return getMarketingPreferencesAccessUrl(token, origin, {
    locale,
    bypassSecret,
  });
});

/** The marketing preferences placeholder link on the running deployment's origin. */
export const getRuntimeMarketingPreferencesPlaceholderUrl =
  workspaceCallbackOriginConfig.pipe(
    Effect.map(getMarketingPreferencesPlaceholderUrl)
  );
