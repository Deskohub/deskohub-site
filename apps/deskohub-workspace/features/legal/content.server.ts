import "server-only";

import type { Locale } from "@/features/i18n";
import { getLegalDocument, type LegalDocumentContent } from "./content";
import type { LegalDocumentVersionOptions } from "./document-version";
import type { LegalDocumentKey } from "./legal-document-summaries";
import { unlimitedAutoRenewalLegalDocuments as czech } from "./locales/cs-CZ/documents";
import { unlimitedAutoRenewalLegalDocuments as english } from "./locales/en-US/documents";
import { supportsUnlimitedAutoRenewalTerms } from "./unlimited-auto-renewal-terms";

const unlimitedAutoRenewalDocuments = { "cs-CZ": czech, "en-US": english };

function getAutoRenewalLegalDocument(
  locale: Locale,
  documentKey: LegalDocumentKey,
  unlimitedAutoRenewalEnabled: boolean
): LegalDocumentContent | undefined {
  if (
    !unlimitedAutoRenewalEnabled ||
    !supportsUnlimitedAutoRenewalTerms(locale) ||
    documentKey === "cookie-policy" ||
    documentKey === "marketing-communications"
  ) {
    return undefined;
  }

  return {
    ...getLegalDocument(locale, documentKey),
    ...unlimitedAutoRenewalDocuments[locale][documentKey],
  };
}

export function getServedLegalDocument(
  locale: Locale,
  documentKey: LegalDocumentKey,
  options?: LegalDocumentVersionOptions
): LegalDocumentContent {
  return (
    getAutoRenewalLegalDocument(
      locale,
      documentKey,
      options?.unlimitedAutoRenewalEnabled ?? false
    ) ?? getLegalDocument(locale, documentKey)
  );
}
