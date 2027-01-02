import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { Schema } from "effect";
import type { ComponentProps, ReactNode } from "react";
import { prerender } from "react-dom/static";
import { discountIdSchema } from "@/features/discounts/contracts";
import { type Locale, locales, m } from "@/features/i18n";
import {
  nextFontLocal,
  nextFontLocalFaces,
} from "@/shared/testing/next-font-local.test-utils";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { compileWorkspaceAppStyles } from "@/shared/testing/workspace-app-styles.test-utils";

const appDirectory = resolve(import.meta.dir, "../../..");
const localeFontsDirectory = join(appDirectory, "features/i18n");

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
  isOfficePageEnabled: async () => false,
}));
mock.module("./landing-page-location-map", () => ({
  LandingPageLocationMap: () => <div className="absolute inset-0" />,
}));
mock.module("next/font/local", () => nextFontLocal);

const { AgentBookingHeroLink } = await import(
  "@/features/ai-assistants/components/agent-booking-hero-link"
);
const { getLocaleFontStyle, languageNameFontStyle } = await import(
  "@/features/i18n/locale-fonts"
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

const localeFontStyle = (locale: Locale) =>
  Object.entries({
    ...languageNameFontStyle,
    ...getLocaleFontStyle(locale, '"Sculpin"'),
  })
    .map(
      ([property, value]) =>
        `${property}: ${String(value).replaceAll('"', "&quot;")}`
    )
    .join("; ");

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
  const brandFont = await readFile(
    join(appDirectory, "assets/fonts/Sculpin/regular.woff2")
  );
  const localeFaces = await Promise.all(
    [...nextFontLocalFaces].flatMap(([family, { sources, declarations }]) =>
      sources.map(
        async ({ path, weight = "400" }) =>
          `@font-face { font-family: ${family}; font-weight: ${weight}; src: url(data:font/woff2;base64,${(await readFile(resolve(localeFontsDirectory, path))).toString("base64")}) format("woff2"); ${declarations.map(({ prop, value }) => `${prop}: ${value};`).join(" ")} }`
      )
    )
  );
  appStyles = `@font-face { font-family: "Sculpin"; font-weight: 300 900; src: url(data:font/woff2;base64,${brandFont.toString("base64")}) format("woff2"); }
${localeFaces.join("\n")}
:root { --font-sculpin: "Sculpin"; }
${await compileWorkspaceAppStyles()}`;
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
    `keeps the whole home page inside bounds and button padding across narrow and enlarged viewports (${locale})`,
    async () => {
      if (!sharedPage) throw new Error("Browser failed to launch.");
      const offering = await LandingPageOfferingSection({ locale });
      const { prelude } = await prerender(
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
                <LandingPageSaleBanner
                  content={{
                    adjustmentKind: "percentage",
                    click: {
                      discountId: Schema.decodeSync(discountIdSchema)("sale-1"),
                      locale,
                      reservationKind: "cowork",
                    },
                    ctaLabel: m.landingSaleBannerCta({}, { locale }),
                    href: `/${locale}/reservation/cowork`,
                    label: {
                      adjustment: "20%",
                      template: "{title}: <discount>{adjustment}</discount>",
                      title: m.landingOfferingCoworkTitle({}, { locale }),
                    },
                    statusLabel: m.landingSaleBannerStatus({}, { locale }),
                  }}
                />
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

        const clipped = await sharedPage.evaluate(() => {
          const viewportWidth = document.documentElement.clientWidth;
          const problems: string[] = [];

          const checkBounds = (
            element: Element,
            left: number,
            right: number,
            sample: string
          ) => {
            if (left < -1.5 || right > viewportWidth + 1.5) {
              problems.push(
                `viewport:${element.tagName.toLowerCase()}:${Math.round(Math.max(right - viewportWidth, -left))}:${sample}`
              );
            }
            for (
              let parent = element.parentElement;
              parent && parent !== document.body;
              parent = parent.parentElement
            ) {
              if (
                !/hidden|clip|auto|scroll/.test(
                  getComputedStyle(parent).overflowX
                )
              ) {
                continue;
              }
              const box = parent.getBoundingClientRect();
              if (left < box.left - 2 || right > box.right + 2) {
                problems.push(
                  `clip:${element.tagName.toLowerCase()}:${Math.round(Math.max(right - box.right, box.left - left))}:${sample}`
                );
              }
              break;
            }
          };

          for (const element of document.querySelectorAll(
            "main a, main button"
          )) {
            if (
              !element.checkVisibility({ visibilityProperty: true }) ||
              element.closest(".sr-only,[aria-hidden=true]")
            ) {
              continue;
            }
            const rect = element.getBoundingClientRect();
            if (rect.width <= 1 || rect.height <= 1) continue;
            checkBounds(
              element,
              rect.left,
              rect.right,
              element.textContent?.trim().slice(0, 30) ?? ""
            );
            const style = getComputedStyle(element);
            const contentLeft =
              rect.left +
              Number.parseFloat(style.borderLeftWidth) +
              Number.parseFloat(style.paddingLeft);
            const contentRight =
              rect.right -
              Number.parseFloat(style.borderRightWidth) -
              Number.parseFloat(style.paddingRight);
            const walker = document.createTreeWalker(
              element,
              NodeFilter.SHOW_TEXT
            );
            for (
              let node = walker.nextNode();
              node !== null;
              node = walker.nextNode()
            ) {
              const text = node.textContent?.trim();
              if (!text) continue;
              const owner = node.parentElement;
              if (!owner || owner.closest(".sr-only,[aria-hidden=true]")) {
                continue;
              }
              const range = document.createRange();
              range.selectNodeContents(node);
              const textRect = range.getBoundingClientRect();
              if (textRect.width <= 0) continue;
              const over = Math.max(
                contentLeft - textRect.left,
                textRect.right - contentRight
              );
              if (over > 1.5) {
                problems.push(
                  `padding:${element.tagName.toLowerCase()}:${Math.round(over)}:${text.slice(0, 30)}`
                );
              }
            }
          }

          const main = document.querySelector("main");
          if (main) {
            const walker = document.createTreeWalker(
              main,
              NodeFilter.SHOW_TEXT
            );
            for (
              let node = walker.nextNode();
              node !== null;
              node = walker.nextNode()
            ) {
              const text = node.textContent?.trim();
              if (!text) continue;
              const owner = node.parentElement;
              if (
                !owner?.checkVisibility({ visibilityProperty: true }) ||
                owner.closest(".sr-only,[aria-hidden=true]")
              ) {
                continue;
              }
              const range = document.createRange();
              range.selectNodeContents(node);
              const textRect = range.getBoundingClientRect();
              if (textRect.width <= 0 || textRect.height <= 0) continue;
              checkBounds(
                owner,
                textRect.left,
                textRect.right,
                text.slice(0, 30)
              );
            }
          }

          return {
            docOverflow: document.documentElement.scrollWidth - viewportWidth,
            problems: problems.slice(0, 10),
          };
        });

        expect({ fontSize, width, ...clipped }).toEqual({
          docOverflow: 0,
          fontSize,
          problems: [],
          width,
        });
      }
    }
  );
}
