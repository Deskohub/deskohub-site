import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { type Browser, chromium, type Page } from "@playwright/test";
import { Schema } from "effect";
import type { ComponentProps, ReactNode } from "react";
import { prerender } from "react-dom/static";
import { advertisedCatalogOfferings } from "@/features/checkout/public-offerings.test-utils";
import { discountIdSchema } from "@/features/discounts/contracts";
import { workspaceReservationProductFamilies } from "@/features/discounts/product-target";
import { type Locale, locales, m } from "@/features/i18n";
import { currencyCZK } from "@/shared/money/currencies";
import {
  formatHtmlStyle,
  loadWorkspaceBrowserStyles,
  measurePageTextFit,
} from "@/shared/testing/browser-text-fit.test-utils";
import { nextFontLocal } from "@/shared/testing/next-font-local.test-utils";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";

const nextServer = await import("next/server");
mock.module("server-only", () => ({}));
mock.module("next/server", () => ({
  ...nextServer,
  connection: () => Promise.resolve(),
}));
mock.module("next/image", () => ({
  default: () => null,
  getImageProps: () => ({ props: { src: "" } }),
}));
mock.module("next/link", () => ({
  default: ({
    children,
    href,
    prefetch: _prefetch,
    scroll: _scroll,
    ...props
  }: Omit<ComponentProps<"a">, "href"> & {
    readonly children?: ReactNode;
    readonly href: string | URL;
    readonly prefetch?: boolean | null;
    readonly scroll?: boolean;
  }) => (
    <a href={href.toString()} {...props}>
      {children}
    </a>
  ),
}));
mock.module("@/features/feature-flags/backend/global-release.server", () => ({
  loadGlobalRelease: async () => "on",
}));
mock.module(
  "@/features/passes/backend/cowork-passes-release-gate.server",
  () => ({
    isCoworkPassesPageOpenAfterConnection: async () => true,
  })
);
mock.module(
  "@/features/public-pages/backend/team-table-public-release.server",
  () => ({
    isTeamTablePageEnabled: async () => true,
  })
);
const meetingRoomRelease = await import(
  "@/features/meeting-room/backend/meeting-room-release-gate.server"
);
mock.module(
  "@/features/meeting-room/backend/meeting-room-release-gate.server",
  () => ({ ...meetingRoomRelease, isMeetingRoomPageEnabled: async () => true })
);
const officeRelease = await import(
  "@/features/office/backend/office-release-gate.server"
);
mock.module("@/features/office/backend/office-release-gate.server", () => ({
  ...officeRelease,
  isOfficePageEnabled: async () => true,
}));
// Every offer with a price and a sale is the longest the section gets.
mock.module("@/features/pricing/backend/price-list.server", () => ({
  loadSharedPriceList: async (locale: Locale) => ({
    catalog: {
      offerings: advertisedCatalogOfferings({
        discountValue: 5_000,
        locale,
        office: {},
      }),
      complete: true,
    },
    tables: {
      prices: [{ seats: 4, base: currencyCZK(40_000) }],
      complete: true,
    },
    variesByVisitor: false,
  }),
}));
mock.module("next/font/local", () => nextFontLocal);

const { AgentBookingHeroLink } = await import(
  "@/features/ai-assistants/components/agent-booking-hero-link"
);
const { getLocaleFontStyle, languageNameFontStyle } = await import(
  "@/features/i18n/locale-fonts"
);
const { getLandingPageSaleBannerContent } = await import(
  "../landing-page-sale-banner-content"
);
const { LandingPageAmenitiesSection } = await import(
  "./landing-page-amenities-section"
);
const { LandingPageContactSection } = await import(
  "./landing-page-contact-section"
);
const { LandingPageFaqTeaserSection } = await import(
  "./landing-page-faq-teaser-section"
);
const { LandingPageHeroSection, landingPageHeroVars } = await import(
  "./landing-page-hero-section"
);
const { LandingPageLocationMapSection } = await import(
  "./landing-page-location-map-section"
);
const { LandingPageOfferingSection } = await import(
  "./landing-page-offering-section"
);
const { LandingPageSaleBanner } = await import("./landing-page-sale-banner");
const { SkipLink } = await import("@/shared/components/skip-link");

const localeFontStyle = (locale: Locale) =>
  formatHtmlStyle({
    ...languageNameFontStyle,
    ...getLocaleFontStyle(locale, '"Sculpin"'),
  });

const viewports = [
  { fontSize: 16, width: 320 },
  { fontSize: 32, width: 360 },
  { fontSize: 16, width: 360 },
  { fontSize: 16, width: 390 },
] as const;

const chromiumAvailable = await playwrightChromiumAvailable();
let browser: Browser | undefined;
let sharedPage: Page | undefined;
let appStyles = "";

beforeAll(async () => {
  if (!chromiumAvailable) return;
  appStyles = await loadWorkspaceBrowserStyles();
  browser = await chromium.launch({ headless: true });
  sharedPage = await browser.newPage({
    reducedMotion: "reduce",
    viewport: { height: 844, width: 360 },
  });
});

afterAll(async () => {
  await sharedPage?.close();
  await browser?.close();
});

for (const locale of locales) {
  test.skipIf(!chromiumAvailable)(
    `keeps the whole home page inside bounds, button padding, and readable line lengths across narrow and enlarged viewports (${locale})`,
    async () => {
      if (!sharedPage) throw new Error("Browser failed to launch.");
      const offering = await LandingPageOfferingSection({ locale });
      const saleBannerContent = getLandingPageSaleBannerContent({
        bookableProducts: workspaceReservationProductFamilies,
        locale,
        reservationKind: "cowork",
        sale: {
          adjustment: { basisPoints: 2000, kind: "percentage" },
          id: Schema.decodeSync(discountIdSchema)("sale-1"),
          products: [{ kind: "cowork" }],
          title: m.landingOfferingCoworkTitle({}, { locale }),
        },
      });
      const { prelude } = await prerender(
        <>
          <SkipLink label={m.skipToMainContent({}, { locale })} />
          <main
            className="overflow-x-clip bg-navy-blue"
            style={landingPageHeroVars}
          >
            <LandingPageHeroSection
              agentBookingEntry={
                <AgentBookingHeroLink className="-mt-10" locale={locale} />
              }
              locale={locale}
              meetingRoomPageEnabled={true}
              overviewSectionId="overview"
              saleBanner={
                <div data-landing-page-sale-banner="">
                  <LandingPageSaleBanner content={saleBannerContent} />
                </div>
              }
            />
            <LandingPageLocationMapSection
              locale={locale}
              locationMapSectionId="location-map"
            />
            {offering}
            <LandingPageAmenitiesSection locale={locale} />
            <LandingPageFaqTeaserSection locale={locale} />
            <LandingPageContactSection
              contactHref={`/${locale}/contact`}
              locale={locale}
            />
          </main>
        </>
      );
      const html = await new Response(prelude).text();

      for (const { fontSize, width } of viewports) {
        await sharedPage.setViewportSize({ height: 844, width });
        await sharedPage.setContent(
          `<!doctype html><html lang="${locale}" style="${localeFontStyle(locale)}"><head><meta charset="utf-8"><style>${appStyles}
          html { font-size: ${fontSize}px !important; }</style></head><body>${html}</body></html>`
        );
        await sharedPage.evaluate(async () => {
          await document.fonts.ready;
        });

        await sharedPage.locator('a[href="#main-content"]').focus();
        const skipLinkInViewport = await sharedPage.evaluate(() => {
          const vw = document.documentElement.clientWidth;
          const link = document.querySelector('a[href="#main-content"]');
          if (!link) return false;
          const rect = link.getBoundingClientRect();
          return rect.left >= -1.5 && rect.right <= vw + 1.5;
        });

        const fit = await measurePageTextFit(sharedPage, {
          minParagraphWidthEm: 6,
          rootSelector: "main",
        });

        const mapOverlap = await sharedPage.evaluate(() => {
          const mapSection = document.querySelector(
            "#location-map section[aria-label]"
          );
          const pill = mapSection?.querySelector("button span");
          const credit = mapSection?.querySelector(":scope > span");
          if (!(pill && credit)) return "missing";
          const pr = pill.getBoundingClientRect();
          const cr = credit.getBoundingClientRect();
          return !(
            pr.bottom <= cr.top + 1 ||
            pr.top >= cr.bottom - 1 ||
            pr.right <= cr.left + 1 ||
            pr.left >= cr.right - 1
          );
        });

        expect({
          fontSize,
          mapOverlap,
          skipLinkInViewport,
          width,
          ...fit,
        }).toEqual({
          docOverflow: 0,
          fontSize,
          mapOverlap: false,
          problems: [],
          skipLinkInViewport: true,
          width,
        });
      }
    }
  );
}

const saleBannerViewports = [
  ...viewports,
  ...[639, 640, 641].flatMap((width) => [
    { fontSize: 16, width },
    { fontSize: 32, width },
  ]),
  ...[720, 768, 1024, 1247, 1248, 1440].map((width) => ({
    fontSize: 32,
    width,
  })),
];

for (const locale of locales) {
  test.skipIf(!chromiumAvailable)(
    `keeps a sale name without spaces readable inside its own column (${locale})`,
    async () => {
      if (!sharedPage) throw new Error("Browser failed to launch.");
      const content = getLandingPageSaleBannerContent({
        bookableProducts: workspaceReservationProductFamilies,
        locale,
        reservationKind: "cowork",
        sale: {
          adjustment: { basisPoints: 2000, kind: "percentage" },
          id: Schema.decodeSync(discountIdSchema)("sale-1"),
          products: [{ kind: "cowork" }],
          title: "W".repeat(40),
        },
      });
      const { prelude } = await prerender(
        <LandingPageSaleBanner content={content} />
      );
      const html = await new Response(prelude).text();
      const problems: unknown[] = [];

      await sharedPage.setContent(
        `<!doctype html><html lang="${locale}" style="${localeFontStyle(locale)}"><head><meta charset="utf-8"><style>${appStyles}</style></head><body>${html}</body></html>`
      );
      await sharedPage.evaluate(async () => {
        await document.fonts.ready;
      });

      for (const { fontSize, width } of saleBannerViewports) {
        await sharedPage.setViewportSize({ height: 844, width });
        const { columnEm, overflow } = await sharedPage.evaluate((size) => {
          document.documentElement.style.setProperty(
            "font-size",
            `${size}px`,
            "important"
          );
          const name = document.querySelector("aside p");
          if (!name) throw new Error("The sale name is missing.");
          const column = name.getBoundingClientRect();
          const text = document.createRange();
          text.selectNodeContents(name);
          return {
            columnEm:
              column.width / Number.parseFloat(getComputedStyle(name).fontSize),
            overflow: Math.max(
              ...Array.from(
                text.getClientRects(),
                ({ right }) => right - column.right
              )
            ),
          };
        }, fontSize);
        if (overflow > 1.5 || columnEm < 6) {
          problems.push({ columnEm, fontSize, overflow, width });
        }
      }
      expect(problems).toEqual([]);
    }
  );
}
