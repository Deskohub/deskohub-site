import { supportedLocales as locales } from "@deskohub/i18n/locale-registry";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import { parseLocalizedPathname } from "@deskohub/i18n/pathname";
import {
  type LegalDocumentKey,
  legalDocumentKeys,
} from "@deskohub/workspace-domain/features/legal/legal-document-versions";

// The proxy imports this module, so it stays clear of the documents and the
// message catalogs.

const legalDocumentKeySet: ReadonlySet<string> = new Set(legalDocumentKeys);

export const isLegalDocumentKey = (value: string): value is LegalDocumentKey =>
  legalDocumentKeySet.has(value);

/** The site path of a published legal document in the locale. */
export function getLegalDocumentPath(
  locale: Locale,
  documentKey: LegalDocumentKey
): string {
  return `/${locale}/${documentKey}`;
}

/**
 * The legal document a site pathname shows, such as `/en-US/privacy-policy`
 * or the locale-agnostic `/privacy-policy`, with the locale it names.
 */
export const findLegalDocumentOfPathname = (
  sitePathname: string
):
  | {
      readonly locale: Locale | undefined;
      readonly documentKey: LegalDocumentKey;
    }
  | undefined => {
  const { locale, pathname } = parseLocalizedPathname(sitePathname, locales);
  const documentKey = pathname.slice(1);
  return isLegalDocumentKey(documentKey) ? { locale, documentKey } : undefined;
};
