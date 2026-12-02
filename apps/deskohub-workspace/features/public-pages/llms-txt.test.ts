import { describe, expect, test } from "bun:test";
import { customerAgentCatalog } from "@deskohub/workspace-backend/features/agent-tools/customer-agent-catalog";
import { getPublicOpeningHours } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { agentInterfacesHeading } from "@/features/agent-tools/agent-interfaces-markdown";
import { advertisedCatalogOfferings } from "@/features/checkout/public-offerings.test-utils";
import { locales, m } from "@/features/i18n";
import type { TeamTablePrice } from "@/features/pricing/team-table-price";
import { serializeMarkdown } from "@/shared/markdown/markdown";
import {
  markdownLinkUrls,
  markdownPlainText,
} from "@/shared/markdown/markdown.test-utils";
import { currencyCZK } from "@/shared/money/currencies";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";
import { llmsTxtMarkdown } from "./llms-txt";
import { publicPageDefinitions } from "./public-page-definitions";
import { type PublicPagePathname, publicPagePathnames } from "./public-pages";
import { getWorkspaceSummary } from "./workspace-summary";

const allPages: ReadonlyArray<PublicPagePathname> = publicPagePathnames;
const locale = "en-US";

const renderLlmsTxt = (
  pages: ReadonlyArray<PublicPagePathname> = allPages,
  officeOpen = true,
  teamTablePrices: ReadonlyArray<TeamTablePrice> = []
) =>
  serializeMarkdown(
    llmsTxtMarkdown({
      pages,
      offerings: advertisedCatalogOfferings({
        locale,
        ...(officeOpen && { office: {} }),
      }),
      teamTablePrices,
      agentInterfaces: {
        ...customerAgentCatalog.published,
        siteToolsRelease: "on",
      },
    })
  );

/** The paths of the linked site pages, leaving out the agent endpoints. */
const sitePagePaths = (urls: ReadonlyArray<string>) =>
  urls
    .filter((url) => url.startsWith("https://"))
    .map((url) => new URL(url).pathname)
    .filter((path) => !path.startsWith("/api/") && !path.startsWith("/."));

const headings = (markdown: string, depth: number) =>
  markdown
    .split("\n")
    .filter((line) => line.startsWith(`${"#".repeat(depth)} `))
    .map((line) => line.slice(depth + 1));

describe("llmsTxtMarkdown", () => {
  test("lists the Team Table booking page once and publishes its configured size prices", () => {
    const markdown = renderLlmsTxt(allPages, true, [
      { seats: 4, base: currencyCZK(24_000), hourly: currencyCZK(8_000) },
    ]);
    const teamTable = "/reservation/table";
    const teamTableLinks = sitePagePaths(markdownLinkUrls(markdown)).filter(
      (path) => path === teamTable
    );

    expect(teamTableLinks).toEqual([teamTable]);
    const text = markdownPlainText(markdown);
    expect(text).toContain(
      m.reservationTableFirstHourPrice(
        { price: "CZK 320" },
        { locale: "en-US" }
      )
    );
    expect(text).toContain(
      m.reservationTableFollowingHourPrice(
        { price: "CZK 80" },
        { locale: "en-US" }
      )
    );
  });

  test("opens with the business name, a summary and the opening hours", () => {
    const markdown = renderLlmsTxt();
    const [title, summary, openingHours] = markdown.split("\n\n");

    expect(title).toBe(`# ${workspaceSiteConstants.brand.name}`);
    expect(summary).toBe(
      `> ${getWorkspaceSummary({
        locale,
        offerings: advertisedCatalogOfferings({ locale, office: {} }),
      })}`
    );
    expect(markdownPlainText(openingHours ?? "")).toBe(
      getPublicOpeningHours(locale)
    );
  });

  test("lists pages by topic in English section order, then the agent interfaces", () => {
    const markdown = renderLlmsTxt();

    // One list per section keeps every bullet a `-`, as llms.txt shows them.
    expect(markdown).not.toMatch(/^\* /m);
    expect(headings(markdown, 2)).toEqual([
      m.publicPageTopicOffer({}, { locale }),
      m.publicPageTopicBooking({}, { locale }),
      m.landingNavPricing({}, { locale }),
      m.landingNavContactLabel({}, { locale }),
      m.footerLegalLabel({}, { locale }),
      agentInterfacesHeading,
    ]);
  });

  test("links each listed page once by its locale-agnostic absolute URL", () => {
    const urls = markdownLinkUrls(renderLlmsTxt());
    const pagePaths = sitePagePaths(urls);

    for (const url of urls) {
      expect(url).toMatch(/^(https:\/\/workspace\.deskohub\.cz\/|mailto:)/);
    }
    for (const path of pagePaths) {
      for (const pageLocale of locales) {
        expect(path.split("/")).not.toContain(pageLocale);
      }
    }
    expect([...pagePaths].sort()).toEqual([...allPages].sort());
  });

  test("names each page by its English title", () => {
    const text = markdownPlainText(renderLlmsTxt());

    for (const pathname of allPages) {
      expect(text).toContain(
        publicPageDefinitions[pathname].title({}, { locale })
      );
    }
  });

  test("lists only the public pages it is given", () => {
    const published = allPages.filter(
      (pathname) =>
        pathname !== "/meeting-room" && pathname !== "/reservation/office"
    );
    const listed = sitePagePaths(
      markdownLinkUrls(renderLlmsTxt(published, false))
    );

    expect([...listed].sort()).toEqual([...published].sort());
  });

  test("lists every offering under the prices and the contact email", () => {
    const text = markdownPlainText(renderLlmsTxt());

    for (const offering of advertisedCatalogOfferings({ locale, office: {} })) {
      expect(text).toContain(offering.name);
    }
    expect(markdownLinkUrls(renderLlmsTxt())).toContain(
      `mailto:${workspaceSiteConstants.contact.infoEmail}`
    );
  });
});

describe("llms.txt facts", () => {
  const summaryAndOpeningHours = (officeOpen: boolean) => {
    const [, summary = "", openingHours = ""] = renderLlmsTxt(
      allPages,
      officeOpen
    ).split("\n\n");
    return {
      summary: markdownPlainText(summary),
      openingHours: markdownPlainText(openingHours),
    };
  };

  test("summarizes the address from the site constants", () => {
    const { summary } = summaryAndOpeningHours(true);
    const { street, cityDistrict, city, postalCode } =
      workspaceSiteConstants.location.address;

    for (const field of [street, cityDistrict, city, postalCode]) {
      expect(summary).toContain(field);
    }
  });

  test("names each offered product once, and no other", () => {
    const productNames = (officeOpen: boolean) =>
      new Set(
        advertisedCatalogOfferings({
          locale,
          ...(officeOpen && { office: {} }),
        }).map(({ name }) => name)
      );
    const allNames = productNames(true);

    for (const officeOpen of [true, false]) {
      const { summary } = summaryAndOpeningHours(officeOpen);
      const offered = productNames(officeOpen);

      for (const name of allNames) {
        expect(summary.split(name)).toHaveLength(offered.has(name) ? 2 : 1);
      }
    }
    expect(productNames(false).size).toBeLessThan(allNames.size);
  });

  test("states the Open Space cut-off from the site constants", () => {
    const { openingHours } = summaryAndOpeningHours(true);

    expect(openingHours).toContain(
      workspaceSiteConstants.openingHours.openSpaceUsableUntil
    );
  });
});
