import type { SupportedLocale } from "@deskohub/i18n/locale-registry";
import { getLocalizedRoutePath } from "@deskohub/i18n/locale-routing";
import { appendVercelPreviewProtectionBypass } from "../../shared/deployment/vercel-preview-protection-bypass";

const marketingPreferencesAccessUrl = (
  token: string,
  origin: URL,
  locale?: SupportedLocale
): URL => {
  const pathname =
    locale === undefined
      ? "/marketing-preferences/access"
      : getLocalizedRoutePath(locale, "/[locale]/marketing-preferences/access");
  const url = new URL(pathname, origin);
  url.searchParams.set("token", token);
  return url;
};

/**
 * Absolute link that opens a customer's marketing preferences with a token
 * from `MarketingManagementService.issue`. Links in email omit the locale so
 * the proxy can choose the recipient's language. A `bypassSecret` lets the
 * recipient through preview protection.
 */
export const getMarketingPreferencesAccessUrl = (
  token: string,
  origin: URL,
  options: {
    readonly locale?: SupportedLocale | undefined;
    readonly bypassSecret?: string | undefined;
  } = {}
): string => {
  const url = marketingPreferencesAccessUrl(token, origin, options.locale);
  appendVercelPreviewProtectionBypass(url, options.bypassSecret, {
    setBypassCookie: true,
  });

  return url.href;
};

/**
 * Stands in for the marketing preferences link where there is no recipient:
 * admin previews and campaign test emails. Its token opens no preferences,
 * and it carries no preview protection bypass, because those emails are
 * shown and logged outside a recipient's inbox.
 */
export const getMarketingPreferencesPlaceholderUrl = (origin: URL): string =>
  marketingPreferencesAccessUrl("preview", origin).href;
