import { describe, expect, test } from "bun:test";
import { resolve } from "node:path";
import { type Locale, locales } from "@/features/i18n";
import { getCanonicalLegalDocument } from "@/features/legal/canonical-document";
import {
  getLegalDocument,
  type LegalDocumentKey,
} from "@/features/legal/content";
import { legalTranslationDates } from "@/features/legal/legal-translation-dates";
import { runtimeImportGraph } from "@/shared/testing/runtime-import-graph.test-utils";
import { workspaceSiteConstants } from "@/shared/utils";
import {
  getPublicPageContentDate,
  publicPageDefinitions,
  publicPages,
} from "./public-page-definitions";

const workspaceRoot = resolve(import.meta.dir, "../..");
const renderingPackage = /^(react|react-dom|server-only|next)(\/|$)/;

test("the registry loads no rendering or server-only modules", async () => {
  const { modules, packages } = await runtimeImportGraph(
    resolve(import.meta.dir, "public-page-definitions.ts"),
    workspaceRoot
  );

  expect(modules.length).toBeGreaterThan(1);
  expect(modules.filter((module) => module.endsWith(".tsx"))).toEqual([]);
  expect(packages.filter((name) => renderingPackage.test(name))).toEqual([]);
});

const legalDocumentKeys = [
  "terms-and-conditions",
  "privacy-policy",
  "cookie-policy",
  "operating-rules",
  "marketing-communications",
] as const satisfies ReadonlyArray<LegalDocumentKey>;

/** Legal pages published before the day their latest revision takes effect. */
const scheduledLegalDocuments = [
  "terms-and-conditions",
  "operating-rules",
] as const satisfies ReadonlyArray<LegalDocumentKey>;

// The legal pages print their date in each locale's long form; English uses
// the day-first form.
const dateFormatLocale = (locale: Locale) =>
  locale === "en-US" ? "en-GB" : locale;

const longDate = (isoDate: string, locale: Locale) =>
  new Intl.DateTimeFormat(dateFormatLocale(locale), {
    day: "numeric",
    month: "long",
    year: "numeric",
    timeZone: "UTC",
  }).format(new Date(`${isoDate}T12:00:00Z`));

const formatUtcDate = (
  isoDate: string,
  locale: Locale,
  options: Intl.DateTimeFormatOptions
) =>
  new Intl.DateTimeFormat(locale, { ...options, timeZone: "UTC" }).format(
    new Date(`${isoDate}T12:00:00Z`)
  );

const fullDate = (isoDate: string, locale: Locale) =>
  formatUtcDate(isoDate, locale, { dateStyle: "long" });

const numericDate = (isoDate: string, locale: Locale) =>
  formatUtcDate(isoDate, locale, {
    day: "numeric",
    month: "numeric",
    year: "numeric",
  });

// A clause spells its date inside a sentence, so some locales write it
// differently from the "last updated" line.
const clauseDate = {
  "en-US": (isoDate) => fullDate(isoDate, "en-US"),
  "cs-CZ": (isoDate) => numericDate(isoDate, "cs-CZ"),
  "de-DE": (isoDate) => fullDate(isoDate, "de-DE"),
  "uk-UA": (isoDate) => fullDate(isoDate, "uk-UA").replace("р.", "року"),
  "sk-SK": (isoDate) => numericDate(isoDate, "sk-SK"),
  "vi-VN": (isoDate) => {
    const { year, month, day } = Temporal.PlainDate.from(isoDate);
    return `ngày ${day} tháng ${month} năm ${year}`;
  },
  "hi-IN": (isoDate) => fullDate(isoDate, "hi-IN"),
} satisfies Record<Locale, (isoDate: string) => string>;

/** The clause that states when a legal document takes effect. */
const effectiveDateClauses = [
  ["terms-and-conditions", "15.3"],
  ["operating-rules", "9.2"],
] as const satisfies ReadonlyArray<readonly [LegalDocumentKey, string]>;

describe("public page content dates", () => {
  test("dates the Open Space seating policy update on each page that presents it", () => {
    for (const path of ["/coworking", "/faq", "/reservation/cowork"] as const) {
      for (const locale of locales) {
        const date = getPublicPageContentDate(
          publicPageDefinitions[path],
          locale
        );
        expect(date >= "2026-11-27").toBe(true);
      }
    }
  });

  test("date each page by its publication or scheduled legal effective date", () => {
    const today = Temporal.Now.plainDateISO("Europe/Prague");

    for (const { pathname, contentDate, localeContentDates } of publicPages) {
      for (const isoDate of [
        contentDate,
        ...Object.values(localeContentDates ?? {}),
      ]) {
        const date = Temporal.PlainDate.from(isoDate);
        expect(date.toString()).toBe(isoDate);
        const scheduledLegalRevision =
          isoDate === contentDate &&
          scheduledLegalDocuments.some((key) => pathname === `/${key}`);
        if (!scheduledLegalRevision) {
          expect(Temporal.PlainDate.compare(date, today)).toBeLessThanOrEqual(
            0
          );
        }
      }
    }
  });

  test.each(scheduledLegalDocuments)(
    "date %s in every locale by its document's latest revision",
    (documentKey) => {
      for (const locale of locales) {
        expect(
          longDate(
            getPublicPageContentDate(
              publicPageDefinitions[`/${documentKey}`],
              locale
            ),
            locale
          )
        ).toBe(getLegalDocument(locale, documentKey).updatedAt);
      }
    }
  );

  test("date each legal page by its document's last update in every locale", () => {
    for (const documentKey of legalDocumentKeys) {
      for (const locale of locales) {
        expect(getLegalDocument(locale, documentKey).updatedAt).toBe(
          longDate(publicPageDefinitions[`/${documentKey}`].contentDate, locale)
        );
      }
    }
  });

  describe.each(effectiveDateClauses)(
    "the effective date in %s clause %s",
    (documentKey, clauseNumber) => {
      test.each(locales)("matches the page's date in %s", (locale) => {
        const { sections }: { sections: { body: string[] }[] } = JSON.parse(
          getCanonicalLegalDocument(getLegalDocument(locale, documentKey))
        );
        const clauses = sections
          .flatMap(({ body }) => body)
          .filter((paragraph) => paragraph.startsWith(`${clauseNumber} `))
          .map((paragraph) => paragraph.slice(clauseNumber.length));
        const date = clauseDate[locale](
          publicPageDefinitions[`/${documentKey}`].contentDate
        );

        expect(clauses).toEqual([expect.stringContaining(date)]);
        // No digit is left over, so 17 December doesn't pass for 7 December.
        expect(clauses.join("").replace(date, "")).not.toMatch(/\d/);
      });
    }
  );

  test("date the cookie policy sitemap entries by the 2026-11-19 republication", () => {
    const page = publicPageDefinitions["/cookie-policy"];
    for (const locale of locales) {
      expect(getPublicPageContentDate(page, locale)).toBe("2026-11-19");
    }
  });

  // A translated locale's legal text can change, as its translation notice
  // did, without a new Czech version or document date.
  test("date each legal page in a translated locale by its translation too", () => {
    for (const documentKey of legalDocumentKeys) {
      expect(
        publicPageDefinitions[`/${documentKey}`].localeContentDates
      ).toEqual(legalTranslationDates);
    }
  });

  // English's translation notice changed with the new locales' translations
  // on 2026-11-09; a translated page takes the later of that day and its
  // Czech document date. Czech keeps each document's date.
  test("date the translated legal pages by the later of their 2026-11-09 translations and the document date", () => {
    for (const documentKey of legalDocumentKeys) {
      const page = publicPageDefinitions[`/${documentKey}`];
      const translatedDate =
        page.contentDate > "2026-11-09" ? page.contentDate : "2026-11-09";
      for (const locale of ["en-US", "de-DE", "uk-UA", "sk-SK"] as const) {
        expect(getPublicPageContentDate(page, locale)).toBe(translatedDate);
      }
      expect(getPublicPageContentDate(page, "cs-CZ")).toBe(page.contentDate);
    }
  });
});

describe("public page titles and descriptions", () => {
  test("title every localized page and include the site name only in absolute titles", () => {
    for (const { title, absoluteTitle } of publicPages) {
      for (const locale of locales) {
        const pageTitle = title({}, { locale });
        expect(pageTitle.trim()).not.toBe("");
        expect(pageTitle.includes(workspaceSiteConstants.brand.name)).toBe(
          absoluteTitle === true
        );
      }
    }
  });

  test("describe every page in every locale", () => {
    for (const { description } of publicPages) {
      for (const locale of locales) {
        expect(description?.({}, { locale }).trim()).toBeTruthy();
      }
    }
  });
});
