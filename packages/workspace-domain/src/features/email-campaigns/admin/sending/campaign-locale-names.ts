import {
  getLocaleDefinition,
  type SupportedLocale,
} from "@deskohub/i18n/locale-registry";

/** The name of a campaign content or recipient language, in that language. */
export const campaignLocaleName = (contentLocale: SupportedLocale) =>
  getLocaleDefinition(contentLocale).nativeName;

export const describeCampaignLocales = (
  contentLocales: readonly SupportedLocale[]
) => contentLocales.map(campaignLocaleName).join(", ");
