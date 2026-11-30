import { createHash } from "node:crypto";
import {
  type SupportedLocale as Locale,
  supportedLocales as locales,
} from "@deskohub/i18n/locale-registry";
import {
  type LegalDocumentKey,
  publishedLegalDocumentVersions,
} from "@deskohub/workspace-domain/features/legal/legal-document-versions";

/** The documents a cookie consent choice is made under. */
const consentBannerDocuments = [
  "privacy-policy",
  "cookie-policy",
] as const satisfies readonly LegalDocumentKey[];

type ConsentBannerDocument = (typeof consentBannerDocuments)[number];

/**
 * The published version of each document the banner is bound to, per locale.
 * Recorded versions, so the server's consent cookie readers, which every
 * request loads, never load the legal texts or React.
 *
 * Recording a new locale's versions changes the banner revision, which
 * reopens the cookie banner for every visitor.
 */
export const consentBannerDocumentVersions: Readonly<
  Partial<Record<Locale, Readonly<Record<ConsentBannerDocument, string>>>>
> = Object.fromEntries(
  locales.map((locale) => [
    locale,
    {
      "privacy-policy":
        publishedLegalDocumentVersions[locale]["privacy-policy"],
      "cookie-policy": publishedLegalDocumentVersions[locale]["cookie-policy"],
    },
  ])
);

const publishedVersionOf = (
  locale: Locale,
  documentKey: ConsentBannerDocument
): string | undefined => consentBannerDocumentVersions[locale]?.[documentKey];

/**
 * The cookie banner revision of the privacy notice and cookie policy in every
 * locale: a positive safe integer that changes whenever either document
 * changes in any locale, which invalidates every saved consent choice and
 * reopens the banner. Switching the site language never changes it. Never 0,
 * the revision every consent cookie saved before the banner was bound to the
 * documents carries. `versionOf` defaults to the published versions.
 */
export function getConsentBannerRevision(
  versionOf: (
    locale: Locale,
    documentKey: ConsentBannerDocument
  ) => string | undefined = publishedVersionOf
): number {
  // Only locales with recorded versions count, in registry order.
  const versions = locales.flatMap((locale) =>
    consentBannerDocuments.flatMap((documentKey) => {
      const version = versionOf(locale, documentKey);
      return version === undefined ? [] : [version];
    })
  );
  const digest = createHash("sha256").update(versions.join("\n")).digest("hex");
  // 48 bits stay well inside Number.MAX_SAFE_INTEGER.
  return Number.parseInt(digest.slice(0, 12), 16) || 1;
}
