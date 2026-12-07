import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  type LegalDocumentKey,
  publishedLegalDocumentVersions,
  unlimitedAutoRenewalPreviewDocumentVersions,
} from "./legal-document-versions";
import { supportsUnlimitedAutoRenewalTerms } from "./unlimited-auto-renewal-terms";

// Checkout, account and administration services load this module, so it reads
// the recorded versions and never the document text or its rendering.

export { legalDocumentHashAlgorithm } from "./legal-document-versions";

export type LegalDocumentVersionOptions = {
  readonly unlimitedAutoRenewalEnabled?: boolean;
};

const autoRenewalVersionOf = (
  locale: Locale,
  documentKey: LegalDocumentKey,
  unlimitedAutoRenewalEnabled: boolean
): string | undefined => {
  if (
    !unlimitedAutoRenewalEnabled ||
    !supportsUnlimitedAutoRenewalTerms(locale) ||
    documentKey === "cookie-policy" ||
    documentKey === "marketing-communications"
  ) {
    return undefined;
  }

  return unlimitedAutoRenewalPreviewDocumentVersions[locale][documentKey];
};

/** The version of the served document: the hash of its canonical text. */
export function getLegalDocumentVersion(
  locale: Locale,
  documentKey: LegalDocumentKey,
  options?: LegalDocumentVersionOptions
): string {
  return (
    autoRenewalVersionOf(
      locale,
      documentKey,
      options?.unlimitedAutoRenewalEnabled ?? false
    ) ?? publishedLegalDocumentVersions[locale][documentKey]
  );
}
