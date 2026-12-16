import { afterEach, describe, expect, mock, test } from "bun:test";
import { acceptedUnlimitedTerms } from "@deskohub/workspace-backend/features/passes/backend/accepted-unlimited-terms";
import { renderToStaticMarkup } from "react-dom/server";
import { locales, m } from "@/features/i18n";
import { serializeMarkdown } from "@/shared/markdown/markdown";
import {
  markdownLinkUrls,
  markdownPlainText,
} from "@/shared/markdown/markdown.test-utils";
import {
  getCanonicalLegalDocument,
  hashLegalDocument,
} from "./canonical-document";
import { InAppLegalPage } from "./components/in-app-legal-page";
import { LegalPage } from "./components/legal-page";
import { getLegalDocument } from "./content";
import { getServedLegalDocument } from "./content.server";
import { getLegalDocumentVersion } from "./document-version";
import { legalPageMarkdown } from "./legal-page-markdown";
import {
  getPaymentSubmitLegalDocuments,
  getPaymentSubmitLegalEvidence,
  isCurrentPaymentSubmitLegalAcceptance,
} from "./payment-submit-evidence";
import { supportsUnlimitedAutoRenewalTerms } from "./unlimited-auto-renewal-terms";

const documentKey = "terms-and-conditions";
const membershipDocumentKeys = [
  documentKey,
  "privacy-policy",
  "operating-rules",
] as const;
let previewEnabled = false;

type CanonicalSections = {
  readonly sections: ReadonlyArray<{
    readonly heading: string;
    readonly body: ReadonlyArray<string>;
  }>;
};

mock.module(
  "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate.server",
  () => ({
    isCoworkUnlimitedAutoRenewalEnabled: async () => previewEnabled,
  })
);

afterEach(() => {
  previewEnabled = false;
});

const collapseWhitespace = (value: string) => value.replace(/\s+/g, " ").trim();

describe.each([
  [
    "cs-CZ",
    "16. Automatické obnovování neomezeného členství",
    {
      [documentKey]: "7. prosince 2026",
      "privacy-policy": "16. prosince 2026",
      "operating-rules": "7. prosince 2026",
    },
  ],
  [
    "en-US",
    "16. Automatic renewal of Unlimited memberships",
    {
      [documentKey]: "7 December 2026",
      "privacy-policy": "16 December 2026",
      "operating-rules": "7 December 2026",
    },
  ],
] as const)("Unlimited renewal terms in %s", (locale, heading, dates) => {
  test.each(membershipDocumentKeys)(
    "serves the same %s in site HTML, in-app HTML, Markdown and version evidence",
    async (key) => {
      const published = getLegalDocument(locale, key);
      const publishedHash = getLegalDocumentVersion(locale, key);
      previewEnabled = true;
      const options = { unlimitedAutoRenewalEnabled: previewEnabled };
      const served = getServedLegalDocument(locale, key, options);
      if (key === documentKey)
        expect(
          JSON.stringify(acceptedUnlimitedTerms(hashLegalDocument(served)))
        ).toBe(getCanonicalLegalDocument(served));
      const canonical: CanonicalSections = JSON.parse(
        getCanonicalLegalDocument(served)
      );
      const updatedAt = dates[key];
      const servedUpdatedAt =
        key === documentKey
          ? {
              "cs-CZ": "12. prosince 2026",
              "en-US": "12 December 2026",
            }[locale]
          : updatedAt;
      expect(published.updatedAt).toBe(updatedAt);
      expect(served.updatedAt).toBe(servedUpdatedAt);
      expect(served.translationNotice).toBe(published.translationNotice);
      const site = renderToStaticMarkup(
        await LegalPage({ locale, documentKey: key })
      );
      const inApp = renderToStaticMarkup(
        await InAppLegalPage({ locale, documentKey: key })
      );
      const markdown = serializeMarkdown(
        legalPageMarkdown(locale, key, options)
      );
      for (const html of [site, inApp]) {
        expect(html).toContain(served.updatedAt);
        // The app can add its query parameter to links to other legal pages.
        const content = html.replaceAll(/ href="[^"]+"/g, "");
        for (const section of served.sections) {
          expect(html).toContain(renderToStaticMarkup(section.heading));
          for (const paragraph of section.body) {
            expect(content).toContain(
              renderToStaticMarkup(paragraph).replaceAll(/ href="[^"]+"/g, "")
            );
          }
        }
      }
      expect(markdownPlainText(markdown)).toBe(
        [
          served.title,
          served.lead,
          `${m.legalPageLastUpdatedLabel({}, { locale })}: ${served.updatedAt}`,
          served.translationNotice ?? "",
          ...canonical.sections.flatMap(({ heading, body }) => [
            heading,
            ...body,
          ]),
        ]
          .map(collapseWhitespace)
          .filter(Boolean)
          .join("\n")
      );
      expect(getLegalDocumentVersion(locale, key, options)).toBe(
        hashLegalDocument(served)
      );
      expect(getLegalDocumentVersion(locale, key, options)).not.toBe(
        publishedHash
      );

      previewEnabled = false;
      expect(
        getServedLegalDocument(locale, key, {
          unlimitedAutoRenewalEnabled: false,
        })
      ).toEqual(published);
      expect(
        getLegalDocumentVersion(locale, key, {
          unlimitedAutoRenewalEnabled: false,
        })
      ).toBe(publishedHash);
    }
  );

  test("links to the numbered renewal section and localized pricing", async () => {
    const published = markdownPlainText(
      serializeMarkdown(legalPageMarkdown(locale, documentKey))
    );
    expect(published).not.toContain(heading);
    previewEnabled = true;
    const options = { unlimitedAutoRenewalEnabled: previewEnabled };
    const site = renderToStaticMarkup(await LegalPage({ locale, documentKey }));
    const inApp = renderToStaticMarkup(
      await InAppLegalPage({ locale, documentKey })
    );
    expect(site).toContain("scroll-mt-[calc(var(--site-header-height)+1rem)]");
    for (const html of [site, inApp]) {
      expect(html).toContain('id="section-16"');
      expect(html).toContain(heading);
      expect(html).toContain(`href="/${locale}/pricing"`);
    }
    const markdown = serializeMarkdown(
      legalPageMarkdown(locale, documentKey, options)
    );
    expect(markdownLinkUrls(markdown)).toContain(
      `https://workspace.deskohub.cz/${locale}/pricing`
    );
    expect(markdownPlainText(markdown).match(/^16\.\d+(?= )/gm)).toEqual(
      Array.from({ length: 9 }, (_, index) => `16.${index + 1}`)
    );
    const plainText = markdownPlainText(markdown);
    expect(plainText).not.toContain("16.11");
    for (const clause of ["7.5 ", "7.6 ", "9.3 ", "9.8 "]) {
      const publishedClause = published
        .split("\n")
        .find((line) => line.startsWith(clause));
      expect(publishedClause).toBeString();
      expect(
        plainText.split("\n").find((line) => line.startsWith(clause))
      ).toBe(publishedClause);
    }
    expect(
      plainText.split("\n").find((line) => line.startsWith("9.7 "))
    ).toContain(
      locale === "en-US"
        ? "A valid statutory withdrawal also stops automatic renewal."
        : "Platným odstoupením podle zákona se také ukončí automatické obnovování."
    );
    const getOrderClause = (document: ReturnType<typeof getLegalDocument>) => {
      const canonical: CanonicalSections = JSON.parse(
        getCanonicalLegalDocument(document)
      );
      return canonical.sections
        .find(({ heading }) => heading.startsWith("4. "))
        ?.body.find((paragraph) => paragraph.startsWith("4.2 "));
    };
    expect(getOrderClause(getLegalDocument(locale, documentKey))).toBeString();
    expect(
      getOrderClause(getServedLegalDocument(locale, documentKey, options))
    ).toBe(getOrderClause(getLegalDocument(locale, documentKey)));
  });

  test("allows verified card replacement without changing the renewal amount or date", () => {
    const options = { unlimitedAutoRenewalEnabled: true } as const;
    const canonical: CanonicalSections = JSON.parse(
      getCanonicalLegalDocument(
        getServedLegalDocument(locale, documentKey, options)
      )
    );
    const renewalFailureClause = canonical.sections
      .find(({ heading }) => heading.startsWith("16."))
      ?.body.find((paragraph) => paragraph.startsWith("16.8 "));

    expect(renewalFailureClause).toBeString();
    if (locale === "cs-CZ") {
      expect(renewalFailureClause).toContain("bez zrušení obnovování");
      expect(renewalFailureClause).toContain("změna potvrzena před 00:00");
      expect(renewalFailureClause).toContain(
        "Do potvrzení změny v účtu se používá dosavadní karta"
      );
      expect(renewalFailureClause).toContain(
        "Změna karty nemění sjednanou částku ani datum obnovení."
      );
    } else {
      expect(renewalFailureClause).toContain("without stopping renewal");
      expect(renewalFailureClause).toContain(
        "confirmation must come before 00:00"
      );
      expect(renewalFailureClause).toContain(
        "The existing card remains in use until the Account confirms the change"
      );
      expect(renewalFailureClause).toContain(
        "does not change the agreed amount or renewal date."
      );
    }
  });

  test("keeps recurring payment references in privacy section 6 gated", () => {
    const getRecipients = (unlimitedAutoRenewalEnabled: boolean) => {
      const canonical: CanonicalSections = JSON.parse(
        getCanonicalLegalDocument(
          getServedLegalDocument(locale, "privacy-policy", {
            unlimitedAutoRenewalEnabled,
          })
        )
      );
      return canonical.sections
        .find(({ heading }) => heading.startsWith("6. "))
        ?.body.join(" ");
    };
    const publishedRecipients = getRecipients(false);
    expect(publishedRecipients).toBeString();
    expect(publishedRecipients).not.toContain("Nexi");
    expect(getRecipients(true)).toContain("Nexi");
  });

  test("records the served terms and house rules and rejects older acceptance", () => {
    const publishedAcceptance = getPaymentSubmitLegalDocuments(locale);
    const publishedHash = getLegalDocumentVersion(locale, documentKey);
    expect(publishedHash).toBe(
      hashLegalDocument(getLegalDocument(locale, documentKey))
    );

    const enabled = { unlimitedAutoRenewalEnabled: true } as const;
    const draftHash = getLegalDocumentVersion(locale, documentKey, enabled);
    expect(draftHash).not.toBe(publishedHash);
    expect(draftHash).toBe(
      hashLegalDocument(getServedLegalDocument(locale, documentKey, enabled))
    );
    const draftAcceptance = getPaymentSubmitLegalDocuments(locale, enabled);
    expect(draftAcceptance).toContainEqual({
      key: documentKey,
      path: `/${locale}/${documentKey}`,
      hash: draftHash,
      hashAlgorithm: "sha256",
    });
    expect(draftAcceptance).toContainEqual({
      key: "operating-rules",
      path: `/${locale}/operating-rules`,
      hash: hashLegalDocument(
        getServedLegalDocument(locale, "operating-rules", enabled)
      ),
      hashAlgorithm: "sha256",
    });
    expect(
      isCurrentPaymentSubmitLegalAcceptance(locale, draftAcceptance, enabled)
    ).toBe(true);
    expect(
      isCurrentPaymentSubmitLegalAcceptance(
        locale,
        publishedAcceptance,
        enabled
      )
    ).toBe(false);
    const evidence = getPaymentSubmitLegalEvidence(
      {
        locale,
        acceptedAt: "2026-11-26T12:00:00Z",
        earlyPerformanceConsent: false,
      },
      enabled
    );
    expect(evidence[draftHash]?.documentHash).toBe(draftHash);
    expect(evidence[publishedHash]).toBeUndefined();

    expect(getLegalDocumentVersion(locale, documentKey)).toBe(publishedHash);
    expect(getPaymentSubmitLegalDocuments(locale)).toEqual(publishedAcceptance);
  });
});

test("keeps other locales and documents on their published version when enabled", () => {
  const enabled = { unlimitedAutoRenewalEnabled: true } as const;
  expect(locales.filter(supportsUnlimitedAutoRenewalTerms).toSorted()).toEqual([
    "cs-CZ",
    "en-US",
  ]);

  for (const locale of locales) {
    for (const key of [
      ...membershipDocumentKeys,
      "marketing-communications",
      "cookie-policy",
    ] as const) {
      if (
        supportsUnlimitedAutoRenewalTerms(locale) &&
        membershipDocumentKeys.some((document) => document === key)
      )
        continue;
      expect(getServedLegalDocument(locale, key, enabled)).toEqual(
        getLegalDocument(locale, key)
      );
    }
  }
});
