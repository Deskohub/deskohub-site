import { join, resolve } from "node:path";
import { getConsentBannerRevision } from "@deskohub/workspace-domain/features/legal/consent-banner-revision";
import {
  publishedLegalDocumentVersions,
  unlimitedAutoRenewalPreviewDocumentVersions,
} from "@deskohub/workspace-domain/features/legal/legal-document-versions";
import { type Locale, locales } from "@/features/i18n";

/**
 * Dates the privacy policy after its text changed, and records what derives
 * from it: its page's content date, its hashes and the cookie banner revision.
 * Run it again to move the date.
 *
 *   bun scripts/date-privacy-policy.ts 2026-12-23
 */
const workspaceRoot = resolve(import.meta.dir, "..");
const legal = join(workspaceRoot, "features/legal");
const packages = resolve(workspaceRoot, "../../packages");
const document = "privacy-policy";

const date = Bun.argv[2] ?? "";
if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) {
  throw new Error("Pass the date as YYYY-MM-DD");
}

const longDate = (locale: Locale) =>
  new Intl.DateTimeFormat(locale === "en-US" ? "en-GB" : locale, {
    dateStyle: "long",
    timeZone: "UTC",
  }).format(new Date(`${date}T12:00:00Z`));

/** Replaces the pattern's only match in the file, or fails. */
const rewrite = async (path: string, pattern: RegExp, replacement: string) => {
  const text = await Bun.file(path).text();
  const parts = text.split(pattern);
  if (parts.length !== 2) {
    throw new Error(`${path} must match ${pattern} once`);
  }
  await Bun.write(path, parts.join(replacement));
};

for (const locale of locales) {
  await rewrite(
    join(legal, "locales", locale, "documents.tsx"),
    /(?<="privacy-policy": \{\n {4}updatedAt: ")[^"]+/,
    longDate(locale)
  );
}
await rewrite(
  join(workspaceRoot, "features/public-pages/public-page-definitions.ts"),
  /(?<=legalPage\("privacy-policy", ")[^"]+/,
  date
);
const renewalTermsTest = join(legal, "unlimited-auto-renewal-terms.test.tsx");
await rewrite(
  renewalTermsTest,
  /(?<="cs-CZ",[^}]*"privacy-policy": ")[^"]+/,
  longDate("cs-CZ")
);
await rewrite(
  renewalTermsTest,
  /(?<="en-US",[^}]*"privacy-policy": ")[^"]+/,
  longDate("en-US")
);

// Loaded only now, so the hashes cover the new dates.
const { hashLegalDocument } = await import(
  "@/features/legal/canonical-document"
);
const { getLegalDocument } = await import("@/features/legal/content");
const { unlimitedAutoRenewalLegalDocuments: czech } = await import(
  "@/features/legal/locales/cs-CZ/documents"
);
const { unlimitedAutoRenewalLegalDocuments: english } = await import(
  "@/features/legal/locales/en-US/documents"
);

const recordedVersions = join(
  packages,
  "workspace-domain/src/features/legal/legal-document-versions.ts"
);
const published = new Map<Locale, string>();
for (const locale of locales) {
  const recorded = publishedLegalDocumentVersions[locale][document];
  const version = hashLegalDocument(getLegalDocument(locale, document));
  published.set(locale, version);
  await rewrite(recordedVersions, new RegExp(recorded), version);
  await rewrite(
    join(legal, "document-version.test.ts"),
    new RegExp(recorded),
    version
  );
}
for (const [locale, preview] of [
  ["cs-CZ", czech],
  ["en-US", english],
] as const) {
  await rewrite(
    recordedVersions,
    new RegExp(unlimitedAutoRenewalPreviewDocumentVersions[locale][document]),
    hashLegalDocument({
      ...getLegalDocument(locale, document),
      ...preview[document],
    })
  );
}
await rewrite(
  join(packages, "workspace-customer-api/src/consent-banner.ts"),
  /(?<=consentBannerRevision = )\d+/,
  String(
    getConsentBannerRevision((locale, documentKey) =>
      documentKey === document
        ? published.get(locale)
        : publishedLegalDocumentVersions[locale][documentKey]
    )
  )
);
