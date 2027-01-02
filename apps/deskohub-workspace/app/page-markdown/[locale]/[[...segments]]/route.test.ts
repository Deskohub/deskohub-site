import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { Effect, Layer } from "effect";
import { advertisedCatalogOfferings } from "@/features/checkout/public-offerings.test-utils";
import { DiscountReleaseGateService } from "@/features/discounts/discount-release-gate.service";
import type { GlobalRelease } from "@/features/feature-flags/backend/global-release";
import { getWorkspacePageUrl, type Locale, m } from "@/features/i18n";
import { getLegalDocument } from "@/features/legal/content";
import { OfficeReleaseGate } from "@/features/office/backend/office-release-gate";
import { PublishedPublicPagesService } from "@/features/public-pages/backend";
import {
  type PublicPage,
  publicPages,
} from "@/features/public-pages/public-page-definitions";
import { publicPageMarkdown } from "@/features/public-pages/public-page-markdown";
import { tableReservationPath } from "@/features/reservation/routes";
import {
  markdownLinkUrls,
  markdownPlainText,
} from "@/shared/markdown/markdown.test-utils";
import { currencyCZK } from "@/shared/money/currencies";

// Outside a Next.js render there is no cache to configure.
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({ ...nextCache, cacheLife: () => {} }));

let coworkPassesRelease: GlobalRelease = "off";
const loadGlobalRelease = mock((_flag: string) =>
  Promise.resolve(coworkPassesRelease)
);
mock.module("@/features/feature-flags/backend/global-release.server", () => ({
  loadGlobalRelease,
}));

// The FAQ's occupancy loader has its own tests; keep this one off Dotypos.
mock.module("@/features/faq/backend/faq-occupancy.server", () => ({
  loadFaqOccupancyStats: () =>
    Promise.resolve({ averageReservationsPerDay: 3, coworkSeatCapacity: 8 }),
}));

// Advertised pricing has its own tests; here every offering is at its
// catalog price, and the office is listed only while its gate is open.
mock.module("@/features/checkout/backend/checkout/public-offerings", () => ({
  loadPublicPriceList: (locale: Locale) =>
    Effect.gen(function* () {
      const officeOpen = yield* OfficeReleaseGate.isOpen;
      return {
        advertisedOn: Temporal.Now.plainDateISO(),
        offerings: advertisedCatalogOfferings({
          locale,
          ...(officeOpen && { office: {} }),
        }),
        complete: true,
      };
    }),
}));
mock.module("@/features/pricing/backend/team-table-price-list.server", () => ({
  loadTeamTablePriceList: () =>
    Effect.succeed({
      prices: [{ seats: 6, base: currencyCZK(60_000) }],
      complete: true,
    }),
}));

// The service's own tests cover release-gate evaluation; here it reports
// which pages are published.
let publishedPages: ReadonlyArray<PublicPage> = publicPages;
const originalLive = PublishedPublicPagesService.Live;
Object.assign(PublishedPublicPagesService, {
  Live: Layer.succeed(PublishedPublicPagesService, {
    list: Effect.sync(() => publishedPages),
  }),
});
// The gate service's own tests cover evaluation; here no discount is
// released, so no sale is looked up.
const originalGatesLive = DiscountReleaseGateService.Live;
Object.assign(DiscountReleaseGateService, {
  Live: DiscountReleaseGateService.fromDecisions({
    calendarSales: false,
    customerDiscounts: false,
    discountCodes: false,
  }),
});
afterAll(() => {
  Object.assign(PublishedPublicPagesService, { Live: originalLive });
  Object.assign(DiscountReleaseGateService, { Live: originalGatesLive });
});

const { GET } = await import("./route");

beforeEach(() => {
  publishedPages = publicPages;
  coworkPassesRelease = "off";
  loadGlobalRelease.mockClear();
});

const getMarkdown = (locale: string, segments?: ReadonlyArray<string>) =>
  GET(
    new Request(
      `https://workspace.example/page-markdown/${locale}/${(segments ?? []).join("/")}`,
      { headers: { accept: "text/markdown" } }
    ),
    { params: Promise.resolve({ locale, ...(segments && { segments }) }) }
  );

describe("public page Markdown route", () => {
  test.each([
    ["en-US", undefined, "https://workspace.deskohub.cz/en-US"],
    ["cs-CZ", ["contact"], "https://workspace.deskohub.cz/cs-CZ/contact"],
    [
      "en-US",
      ["reservation", "cowork"],
      "https://workspace.deskohub.cz/en-US/reservation/cowork",
    ],
  ])(
    "serves %s %p as Markdown naming its HTML page",
    async (locale, segments, canonical) => {
      const response = await getMarkdown(locale, segments);

      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe(
        "text/markdown; charset=utf-8"
      );
      expect(response.headers.get("vary")).toBe("Accept");
      expect(response.headers.get("link")).toBe(
        `<${canonical}>; rel="canonical"`
      );
      expect(response.headers.get("x-robots-tag")).toBe("noindex");
      expect(await response.text()).toMatch(/^# /);
    }
  );

  test.each(["en-US", "cs-CZ"] as const)(
    "renders a legal page from its %s document",
    async (locale) => {
      const response = await getMarkdown(locale, ["privacy-policy"]);
      const document = getLegalDocument(locale, "privacy-policy");

      expect(await response.text()).toStartWith(`# ${document.title}\n`);
    }
  );

  test.each(["on", "off", "undecided"] as const)(
    "includes the membership price only when its global release is on (%s)",
    async (release) => {
      coworkPassesRelease = release;
      const locale = "cs-CZ";
      const response = await getMarkdown(locale, ["pricing"]);
      const markdown = await response.text();

      expect(response.status).toBe(200);
      expect(loadGlobalRelease).toHaveBeenCalledWith("cowork_passes");
      expect(markdown.includes(m.passUnlimited({}, { locale }))).toBe(
        release === "on"
      );
      expect(markdown.includes("/ 30 dní")).toBe(release === "on");
    }
  );

  describe.each([
    ["home", undefined, m.landingOfferingPassesLink],
    ["coworking", ["coworking"], m.coworkingComparePassesLink],
    [
      "coworking booking",
      ["reservation", "cowork"],
      m.passPurchaseOffersHeading,
    ],
  ] as const)("the %s page", (_page, segments, passesLabel) => {
    test.each(["on", "off", "undecided"] as const)(
      "links to the pass prices only when their global release is on (%s)",
      async (release) => {
        coworkPassesRelease = release;
        const locale = "en-US";
        const markdown = await (await getMarkdown(locale, segments)).text();

        expect(
          markdown.includes(
            `[${passesLabel({}, { locale })}](https://workspace.deskohub.cz/pricing)`
          )
        ).toBe(release === "on");
      }
    );
  });

  test("renders every page of the registry in every locale", async () => {
    for (const { pathname } of publicPages) {
      for (const locale of ["en-US", "cs-CZ"] as const) {
        const segments = pathname.split("/").filter(Boolean);
        const response = await getMarkdown(
          locale,
          segments.length > 0 ? segments : undefined
        );
        expect(response.status).toBe(200);
        expect(publicPageMarkdown[pathname]).toBeDefined();
      }
    }
  });

  test("has no Markdown for a gated page production does not serve", async () => {
    publishedPages = publicPages.filter(
      ({ pathname }) => pathname !== "/meeting-room"
    );

    const response = await getMarkdown("en-US", ["meeting-room"]);

    expect(response.status).toBe(404);
    expect(response.headers.get("content-type")).toBe(
      "text/markdown; charset=utf-8"
    );
  });

  test.each(["en-US", "cs-CZ"] as const)(
    "answers a %s path no page serves with a Markdown 404 linking llms.txt",
    async (locale) => {
      const response = await getMarkdown(locale, ["no-such-page"]);
      const markdown = await response.text();

      expect(response.status).toBe(404);
      expect(response.headers.get("content-type")).toBe(
        "text/markdown; charset=utf-8"
      );
      expect(response.headers.get("x-robots-tag")).toBe("noindex");
      expect(markdown).toStartWith(`# ${m.notFoundTitle({}, { locale })}\n`);
      expect(markdown).toContain("(https://workspace.deskohub.cz/llms.txt)");
      expect(markdown).toContain("(https://workspace.deskohub.cz/sitemap.xml)");
    }
  );

  test("the released Team Table route serves its rates and the closed route returns 404", async () => {
    const segments = ["reservation", "table"];
    const open = await getMarkdown("en-US", segments);

    expect(open.status).toBe(200);
    const openText = markdownPlainText(await open.text());
    expect(openText).toContain(
      m.reservationTableBookingPrice({ price: "CZK 600" }, { locale: "en-US" })
    );

    publishedPages = publicPages.filter(
      ({ pathname }) => pathname !== "/reservation/table"
    );
    expect((await getMarkdown("en-US", segments)).status).toBe(404);
  });

  test("the cowork booking page links the Team Table only while its page is released", async () => {
    const segments = ["reservation", "cowork"];
    const link = getWorkspacePageUrl(tableReservationPath);
    const open = await getMarkdown("en-US", segments);
    expect(markdownLinkUrls(await open.text())).toContain(link);

    publishedPages = publicPages.filter(
      ({ pathname }) => pathname !== tableReservationPath
    );
    const closed = await getMarkdown("en-US", segments);
    expect(closed.status).toBe(200);
    expect(markdownLinkUrls(await closed.text())).not.toContain(link);
  });

  test.each([
    ["en-US", ["account"]],
    ["en-US", ["checkout", "pay"]],
    [
      "en-US",
      ["reservation", "status", "019edbcf-5026-7ecc-821b-eda46998eaaa"],
    ],
    ["en-US", ["admin"]],
    ["en-US", ["logo"]],
    ["en-US", ["testing"]],
    ["fr-FR", ["contact"]],
  ])(
    "has no Markdown for %s %p, which is not a public page",
    async (locale, segments) => {
      const response = await getMarkdown(locale, segments);

      expect(response.status).toBe(404);
      expect(response.headers.get("x-robots-tag")).toBe("noindex");
    }
  );
});
