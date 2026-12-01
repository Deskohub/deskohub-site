import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";

/** Locales in which checkout can show the complete renewal terms. */
export function supportsUnlimitedAutoRenewalTerms(
  locale: Locale
): locale is "cs-CZ" | "en-US" {
  return locale === "cs-CZ" || locale === "en-US";
}
