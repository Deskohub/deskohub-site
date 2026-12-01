import { describe, expect, mock, test } from "bun:test";
import type { LegalDocumentKey } from "@deskohub/workspace-domain/features/legal/legal-document-versions";
import { renderToStaticMarkup } from "react-dom/server";
import type { Locale } from "@/features/i18n";
import { getLegalDocument } from "../content";
import { InAppLegalPage } from "./in-app-legal-page";
import { LegalPage } from "./legal-page";

mock.module(
  "@/features/passes/backend/cowork-unlimited-auto-renewal-release-gate.server",
  () => ({
    isCoworkUnlimitedAutoRenewalEnabled: async () => false,
  })
);

const variants = {
  page: LegalPage,
  "in-app": InAppLegalPage,
} as const;

const render = async (
  variant: keyof typeof variants,
  locale: Locale,
  documentKey: LegalDocumentKey
) => {
  const Page = variants[variant];
  return renderToStaticMarkup(await Page({ locale, documentKey }));
};

const textOf = (html: string, tag: string) =>
  [...html.matchAll(new RegExp(`<${tag}[^>]*>(.*?)</${tag}>`, "gs"))].map(
    ([, inner]) => inner.replace(/<[^>]+>/g, "")
  );

const escapeHtml = (text: string) => renderToStaticMarkup(text);

const legalHrefsOf = (html: string) =>
  [...html.matchAll(/href="(\/[^"]*)"/g)].map(([, href]) =>
    href.replaceAll("&amp;", "&")
  );

describe.each(["page", "in-app"] as const)("the %s variant", (variant) => {
  test.each([
    ["en-US", "privacy-policy"],
    ["cs-CZ", "terms-and-conditions"],
    ["de-DE", "marketing-communications"],
  ] as const)(
    "shows %s %s's title, date, lead and sections in order",
    async (locale, documentKey) => {
      const document = getLegalDocument(locale, documentKey);
      const html = await render(variant, locale, documentKey);

      expect(textOf(html, "h1")).toEqual([escapeHtml(document.title)]);
      expect(textOf(html, "h2")).toEqual(
        document.sections.map((section) => escapeHtml(section.heading))
      );
      expect(html).toContain(escapeHtml(document.lead));
      expect(html).toContain(escapeHtml(document.updatedAt));
      // Translations carry a notice that the Czech text governs.
      expect(
        document.translationNotice === undefined ||
          html.includes(escapeHtml(document.translationNotice))
      ).toBe(true);
    }
  );
});

describe("the in-app variant", () => {
  test("renders no site header, navigation or footer", async () => {
    const html = await render("in-app", "en-US", "privacy-policy");

    expect(html).not.toMatch(/<(header|nav|footer)\b/);
    expect(html.match(/<main\b/g)).toHaveLength(1);
  });

  test("links other legal documents in the app's variant", async () => {
    const appLinks = legalHrefsOf(
      await render("in-app", "en-US", "marketing-communications")
    );
    const siteLinks = legalHrefsOf(
      await render("page", "en-US", "marketing-communications")
    );

    expect(siteLinks.length).toBeGreaterThan(0);
    expect(siteLinks.every((href) => !href.includes("native="))).toBe(true);
    expect(appLinks).toEqual(siteLinks.map((href) => `${href}?native=1`));
  });
});
