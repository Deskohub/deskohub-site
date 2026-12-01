import type { LegalDocumentKey } from "@deskohub/workspace-domain/features/legal/legal-document-versions";
import type { Locale } from "@/features/i18n";
import { getLocalizedPagePath } from "@/features/i18n/page-path";

export type { LegalDocumentKey } from "@deskohub/workspace-domain/features/legal/legal-document-versions";

/**
 * Where the proxy serves a legal document the mobile app opened: the same
 * text without the site's header, footer and consent banner.
 */
export const getInAppLegalDocumentPath = (
  locale: Locale,
  documentKey: LegalDocumentKey
) =>
  getLocalizedPagePath(locale, "/[locale]/in-app/[document]", {
    document: documentKey,
  });
