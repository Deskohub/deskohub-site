import {
  getMarketingPreferencesAccessUrl as getAccessUrl,
  getMarketingPreferencesPlaceholderUrl,
} from "@deskohub/workspace-domain/features/legal/marketing-preferences-access-url";
import { Effect } from "effect";
import { readVercelPreviewProtectionBypassSecret } from "@/features/checkout/backend/checkout/vercel-preview-protection-bypass";
import type { Locale } from "@/features/i18n";
import { getWorkspaceRuntimeCallbackOrigin } from "@/shared/backend/config/workspace-url.config";

/**
 * Absolute link that opens a customer's marketing preferences, carrying the
 * running deployment's preview protection bypass.
 */
export const getMarketingPreferencesAccessUrl = (
  token: string,
  origin: URL,
  locale?: Locale
): string =>
  getAccessUrl(token, origin, {
    locale,
    bypassSecret: readVercelPreviewProtectionBypassSecret(),
  });

/** The marketing preferences link on the running deployment's origin. */
export const getRuntimeMarketingPreferencesAccessUrl = (
  token: string,
  locale?: Locale
) =>
  getWorkspaceRuntimeCallbackOrigin.pipe(
    Effect.map((origin) =>
      getMarketingPreferencesAccessUrl(token, origin, locale)
    )
  );

/** The marketing preferences placeholder link on the running deployment's origin. */
export const getRuntimeMarketingPreferencesPlaceholderUrl =
  getWorkspaceRuntimeCallbackOrigin.pipe(
    Effect.map(getMarketingPreferencesPlaceholderUrl)
  );
