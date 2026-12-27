import { getLocaleDefinition } from "@deskohub/i18n/locale-registry";
import { isLocale, type Locale } from "@deskohub/i18n/paraglide/runtime";
import {
  type EmailDocument,
  requiredEmailLocale,
} from "@deskohub/workspace-admin-api";

/** Picks the best published translation for a recipient locale via the fallback chain. */
export const resolveEmailDocumentLocale = (
  document: EmailDocument,
  recipientLocale: Locale
): Locale => {
  const chain = [
    recipientLocale,
    ...getLocaleDefinition(recipientLocale).fallbackChain,
  ];
  for (const candidate of chain) {
    if (Object.hasOwn(document.translations, candidate)) return candidate;
  }
  return requiredEmailLocale;
};

/**
 * The language a one-off library email is prepared and rendered in. An
 * operational email reaches every recipient, in the nearest language it has;
 * a marketing one skips a recipient whose language it lacks.
 */
export const onceEmailContentLocale = <Recipient extends string>(
  document: EmailDocument,
  recipientLocale: Recipient
): Recipient | Locale =>
  document.purpose === "operational" && isLocale(recipientLocale)
    ? resolveEmailDocumentLocale(document, recipientLocale)
    : recipientLocale;
