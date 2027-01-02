import { describe, expect, test } from "bun:test";
import type { PublicOffering } from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { Effect, Schema } from "effect";
import {
  getWorkspaceMeetingRoomProductTitle,
  getWorkspaceOfficeProductTitle,
  getWorkspaceProductTierTitle,
} from "@/features/checkout/product-catalog.i18n";
import { advertisedCatalogOfferings } from "@/features/checkout/public-offerings.test-utils";
import { discountIdSchema } from "@/features/discounts/contracts";
import { workspaceReservationProductFamilies } from "@/features/discounts/product-target";
import { getFaqAnswerId, getFaqQuestions } from "@/features/faq";
import { locales, m } from "@/features/i18n";
import {
  getFamilyStartingPrice,
  getStartingPriceLines,
  getTeamTableStartingPrice,
  type StartingPrice,
} from "@/features/pricing/starting-price";
import type { TeamTablePrice } from "@/features/pricing/team-table-price";
import type { PublicPageMarkdownSources } from "@/features/public-pages/public-page-markdown";
import { serializeMarkdown } from "@/shared/markdown/markdown";
import {
  markdownLinkUrls,
  markdownPlainText,
  messagePlainText,
} from "@/shared/markdown/markdown.test-utils";
import { currencyCZK } from "@/shared/money/currencies";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";
import {
  workspaceFormattedAddress,
  workspaceGoogleDirectionsUrl,
} from "@/shared/utils/workspace-location-map";
import type { LandingPageSaleBannerContent } from "./components/landing-page-sale-banner";
import { getLandingPageAmenities } from "./landing-page-amenities";
import { landingPageMarkdown } from "./landing-page-markdown";
import { getLandingPageSaleBannerContent } from "./landing-page-sale-banner-content";

const sources = (
  meetingRoomPublished: boolean,
  saleBanner?: LandingPageSaleBannerContent,
  officePublished = true,
  teamTablePublished = false,
  passes?: PublicPageMarkdownSources["passes"],
  offerings: ReadonlyArray<PublicOffering> = [],
  teamTablePrices: ReadonlyArray<TeamTablePrice> = []
): PublicPageMarkdownSources => ({
  isPublished: (pathname) =>
    !(
      (pathname === "/meeting-room" && !meetingRoomPublished) ||
      (pathname === "/reservation/office" && !officePublished) ||
      (pathname === "/reservation/table" && !teamTablePublished)
    ),
  offerings: Effect.succeed(offerings),
  teamTablePrices: Effect.succeed(teamTablePrices),
  saleBanner: Effect.succeed(saleBanner),
  passes,
});

const renderLandingPage = async (
  locale: (typeof locales)[number],
  meetingRoomPublished: boolean,
  saleBanner?: LandingPageSaleBannerContent,
  officePublished = true,
  teamTablePublished = false
) =>
  serializeMarkdown(
    await Effect.runPromise(
      landingPageMarkdown(
        locale,
        sources(
          meetingRoomPublished,
          saleBanner,
          officePublished,
          teamTablePublished
        )
      )
    )
  );

test("links Team Table only while its booking page is published", async () => {
  const url = "https://workspace.deskohub.cz/reservation/table";

  expect(
    markdownLinkUrls(await renderLandingPage("en-US", true))
  ).not.toContain(url);
  expect(
    markdownLinkUrls(
      await renderLandingPage("en-US", true, undefined, true, true)
    )
  ).toContain(url);
});

/** The banner the HTML page shows for a 20% sale on every cowork product. */
const coworkSaleBanner = (locale: (typeof locales)[number]) =>
  getLandingPageSaleBannerContent({
    bookableProducts: workspaceReservationProductFamilies,
    locale,
    reservationKind: "cowork",
    sale: {
      id: Schema.decodeUnknownSync(discountIdSchema)("summer-sale"),
      title: "*Summer* sale",
      adjustment: { kind: "percentage", basisPoints: 2000 },
      products: [{ kind: "cowork" }],
    },
  });

/**
 * The banner's sentence as the HTML page fills its template, with whitespace
 * collapsed as `markdownPlainText` collapses it.
 */
const bannerSentence = ({ label }: LandingPageSaleBannerContent) =>
  label.template
    .replace("{title}", label.title)
    .replace("{adjustment}", label.adjustment)
    .replace(/<\/?discount>/g, "")
    .replace(/\s+/g, " ");

// Left out on purpose: the metadata title and description, which the page
// sends as metadata; the hero image, carousel and map labels and alt text
// (landingHeroImageAlt, landingCarousel*, landingLocationMapAlt); and the
// decorative contact badge (landingNavContactLabel).
describe.each(locales)("landingPageMarkdown in %s", (locale) => {
  const infoEmail = workspaceSiteConstants.contact.infoEmail;
  const origin = "https://workspace.deskohub.cz";

  test("shows the hero, location, offering, amenities, questions and contact facts in page order", async () => {
    const markdown = await renderLandingPage(locale, true);

    expect(markdownPlainText(markdown)).toBe(
      [
        m.landingHeroTitle({}, { locale }),
        m.landingHeroSubtitle({}, { locale }),
        m.landingHeroMeetingRoomCta({}, { locale }),
        m.landingHeroPrimaryCta({}, { locale }),
        m.landingHeroSecondaryCta({}, { locale }),
        m.landingLocationMapTitle({}, { locale }),
        workspaceFormattedAddress,
        m.landingLocationTransport({}, { locale }),
        m.landingAccessTitle({}, { locale }),
        m.landingAccessStepBook({}, { locale }),
        m.landingAccessStepEmail({}, { locale }),
        m.landingAccessStepKeypad({}, { locale }),
        m.landingAccessStepStay({}, { locale }),
        m.landingLocationMapCta({}, { locale }),
        m.landingOfferingTitle({}, { locale }),
        messagePlainText(m.landingOfferingLead({}, { locale })),
        m.landingOfferingCoworkTitle({}, { locale }),
        `${getWorkspaceProductTierTitle("open-space", locale)}: ${m.landingOfferingOpenSpaceText({}, { locale })}`,
        `${getWorkspaceProductTierTitle("reserved-desk", locale)}: ${m.landingOfferingReservedDeskText({}, { locale })}`,
        m.coworkReservationLink({}, { locale }),
        m.landingOfferingCoworkPageLink({}, { locale }),
        getWorkspaceMeetingRoomProductTitle(locale),
        m.landingOfferingMeetingRoomText({}, { locale }),
        m.meetingRoomReservationLink({}, { locale }),
        m.landingOfferingMeetingRoomPageLink({}, { locale }),
        getWorkspaceOfficeProductTitle(locale),
        m.publicOfferingOfficeDescription({}, { locale }),
        m.landingOfferingOfficeBookingLink({}, { locale }),
        m.landingOfferingTtrpgTitle({}, { locale }),
        m.landingOfferingTtrpgText({}, { locale }),
        m.landingOfferingTtrpgLink({}, { locale }),
        messagePlainText(m.landingOfferingEvents({}, { locale })),
        m.landingAmenitiesTitle({}, { locale }),
        ...getLandingPageAmenities(locale).map(
          ({ title, text }) => `${title}: ${text}`
        ),
        m.landingFaqTeaserTitle({}, { locale }),
        ...getFaqQuestions(locale).map(({ question }) => question),
        m.landingFaqTeaserLink({}, { locale }),
        m.landingFooterContactTitle({}, { locale }),
        m.landingFooterContactLead({}, { locale }),
        infoEmail,
        m.landingFooterContactCta({}, { locale }),
      ].join("\n")
    );
    expect(markdown).toStartWith(`# ${m.landingHeroTitle({}, { locale })}`);
  });

  test("links each call to action to its absolute, locale-agnostic target", async () => {
    const markdown = await renderLandingPage(locale, true);

    expect(markdownLinkUrls(markdown)).toEqual([
      `${origin}/meeting-room`,
      `${origin}/reservation/cowork`,
      `${origin}/contact`,
      workspaceGoogleDirectionsUrl,
      `${origin}/pricing`,
      `${origin}/reservation/cowork`,
      `${origin}/coworking`,
      `${origin}/reservation/meeting-room`,
      `${origin}/meeting-room`,
      `${origin}/reservation/office`,
      `${origin}/ttrpg-room`,
      `${origin}/contact`,
      ...getFaqQuestions(locale).map(
        ({ value }) => `${origin}/faq#${getFaqAnswerId(value)}`
      ),
      `${origin}/faq`,
      `mailto:${infoEmail}`,
      `${origin}/contact`,
    ]);
  });

  test("starts each offer with its price and sale from the price list", async () => {
    const offerings = advertisedCatalogOfferings({
      discountValue: 5_000,
      locale,
      office: {},
    });
    const tables = [{ seats: 4, base: currencyCZK(40_000) }];
    const lines = markdownPlainText(
      serializeMarkdown(
        await Effect.runPromise(
          landingPageMarkdown(
            locale,
            sources(true, undefined, true, true, undefined, offerings, tables)
          )
        )
      )
    ).split("\n");
    const expectPrice = (title: string, price: StartingPrice | undefined) => {
      const expected = getStartingPriceLines(price).map((line) =>
        line.replace(/\s/g, " ")
      );
      expect(expected.length).toBeGreaterThan(0);
      const start = lines.indexOf(title) + 1;
      expect(lines.slice(start, start + expected.length)).toEqual(expected);
    };
    const family = (kind: PublicOffering["kind"]) =>
      getFamilyStartingPrice(offerings, kind, locale);

    expectPrice(m.landingOfferingCoworkTitle({}, { locale }), family("cowork"));
    expectPrice(
      m.reservationTableProductTitle({}, { locale }),
      getTeamTableStartingPrice(tables, locale)
    );
    expectPrice(
      getWorkspaceMeetingRoomProductTitle(locale),
      family("meeting-room")
    );
    expectPrice(getWorkspaceOfficeProductTitle(locale), family("office"));
  });

  test("adds a link to the pass prices only while passes are released", async () => {
    const pricingUrl = `${origin}/pricing`;
    const pricingLinks = (markdown: string) =>
      markdownLinkUrls(markdown).filter((url) => url === pricingUrl);
    const passLink = `[${m.landingOfferingPassesLink({}, { locale })}](${pricingUrl})`;

    const closed = await renderLandingPage(locale, true);
    const released = serializeMarkdown(
      await Effect.runPromise(
        landingPageMarkdown(
          locale,
          sources(true, undefined, true, false, { offersAutoRenewal: false })
        )
      )
    );

    expect(pricingLinks(closed)).toHaveLength(1);
    expect(pricingLinks(released)).toHaveLength(2);
    expect(closed).not.toContain(passLink);
    expect(released).toContain(passLink);
  });

  test("shows an active sale's banner under the hero heading, as the HTML page does", async () => {
    const banner = coworkSaleBanner(locale);
    const markdown = await renderLandingPage(locale, true, banner);

    expect(banner.label.template).toBe(
      m.landingSaleBannerAllCoworkProducts(
        { title: "{title}", adjustment: "{adjustment}" },
        { locale }
      )
    );
    expect(markdownPlainText(markdown).split("\n").slice(0, 5)).toEqual([
      m.landingHeroTitle({}, { locale }),
      m.landingSaleBannerStatus({}, { locale }),
      bannerSentence(banner),
      m.landingSaleBannerCta({}, { locale }),
      m.landingHeroSubtitle({}, { locale }),
    ]);
    expect(bannerSentence(banner)).toContain("*Summer* sale");
    expect(markdown).toContain(`**${banner.label.adjustment}**`);
    expect(markdownLinkUrls(markdown)[0]).toBe(
      `${origin}${banner.href.slice(`/${locale}`.length)}`
    );
  });

  test("offers private offices, or notes that they are not offered while office booking is unpublished", async () => {
    const offered = await renderLandingPage(locale, true);
    const unpublished = await renderLandingPage(locale, true, undefined, false);

    expect(markdownPlainText(offered)).not.toContain(
      m.landingOfferingOffices({}, { locale })
    );
    expect(markdownLinkUrls(unpublished)).not.toContain(
      `${origin}/reservation/office`
    );
    expect(markdownPlainText(unpublished)).toContain(
      `${messagePlainText(m.landingOfferingEvents({}, { locale }))} ${m.landingOfferingOffices({}, { locale })}`
    );
  });

  test("leaves out the meeting room call to action while that page is unpublished", async () => {
    const published = await renderLandingPage(locale, true);
    const markdown = await renderLandingPage(locale, false);

    // Structural, not textual: other landing copy may repeat the call to
    // action's words (vi-VN, hi-IN), so only the links can show it is gone.
    // Both meeting room page links (hero and offering) drop out; every other
    // link stays in order.
    expect(markdownLinkUrls(markdown)).toEqual(
      markdownLinkUrls(published).filter(
        (url) => url !== `${origin}/meeting-room`
      )
    );
    expect(markdownPlainText(markdown)).toContain(
      m.landingHeroPrimaryCta({}, { locale })
    );
  });
});
