import {
  type LegalDocumentKey,
  publishedLegalDocumentVersions,
  unlimitedAutoRenewalPreviewDocumentVersions,
} from "@deskohub/workspace-domain/features/legal/legal-document-versions";
import type { Locale } from "@/features/i18n";
import { isUnlimitedAutoRenewalPreviewEnabled } from "@/features/passes/backend/unlimited-auto-renewal-preview.server";
import { supportsUnlimitedAutoRenewalTerms } from "./unlimited-auto-renewal-terms";

// Checkout, account and administration services load this module, so it reads
// the recorded versions and never the document text or its rendering.

export { legalDocumentHashAlgorithm } from "@deskohub/workspace-domain/features/legal/legal-document-versions";

const previewVersionOf = (
  locale: Locale,
  documentKey: LegalDocumentKey
): string | undefined => {
  if (
    !supportsUnlimitedAutoRenewalTerms(locale) ||
    !isUnlimitedAutoRenewalPreviewEnabled() ||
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
  documentKey: LegalDocumentKey
): string {
  return (
    previewVersionOf(locale, documentKey) ??
    publishedLegalDocumentVersions[locale][documentKey]
  );
}
