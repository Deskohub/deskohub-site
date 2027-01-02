import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { type Browser, chromium, type Page } from "@playwright/test";
import type { ComponentProps } from "react";
import { prerender } from "react-dom/static";
import type { LocalePreferenceSaving } from "@/features/account/switch-locale";
import { type Locale, locales } from "@/features/i18n";
import { AppInstallOffer } from "@/features/mobile-distribution/app-install-call-to-action";
import {
  formatHtmlStyle,
  loadWorkspaceBrowserStyles,
  measurePageTextFit,
} from "@/shared/testing/browser-text-fit.test-utils";
import { nextFontLocal } from "@/shared/testing/next-font-local.test-utils";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";

let currentLocale: Locale = "en-US";

const nextCache = await import("next/cache");
mock.module("next/cache", () => ({ ...nextCache, cacheLife: () => undefined }));
mock.module("@/features/i18n/server/request-locale", () => ({
  getRequestLocale: () => Promise.resolve(currentLocale),
}));
const nextNavigation = await import("next/navigation");
mock.module("next/navigation", () => ({
  ...nextNavigation,
  usePathname: () => `/${currentLocale}`,
  useSearchParams: () => new URLSearchParams(),
}));
mock.module("@/shared/components/guarded-link", () => ({
  GuardedLink: ({
    children,
    href,
    prefetch: _prefetch,
    ...props
  }: Omit<ComponentProps<"a">, "href"> & {
    readonly href: string | URL;
    readonly prefetch?: boolean | "auto" | null;
  }) => (
    <a href={href.toString()} {...props}>
      {children}
    </a>
  ),
}));
mock.module("next/font/local", () => nextFontLocal);

const { getLocaleFontStyle, languageNameFontStyle } = await import(
  "@/features/i18n/locale-fonts"
);
const { PublicSiteFooter } = await import("./public-site-footer");

const localeFontStyle = (locale: Locale) =>
  formatHtmlStyle({
    ...languageNameFontStyle,
    ...getLocaleFontStyle(locale, '"Sculpin"'),
  });

const guestPreference: LocalePreferenceSaving = {
  signedIn: Promise.resolve(false),
  save: () => Promise.resolve(),
};

const installDecisions = [
  "download-android",
  "open-android-app",
  "install-web-app",
  "ios-add-to-home-screen",
] as const;

const viewports = [
  { fontSize: 16, width: 320 },
  { fontSize: 32, width: 360 },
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
    viewport: { height: 740, width: 360 },
  });
});

afterAll(async () => {
  await sharedPage?.close();
  await browser?.close();
});

for (const locale of locales) {
  test.skipIf(!chromiumAvailable)(
    `keeps the footer and every install offer inside bounds at 320px and 360px / 200% text (${locale})`,
    async () => {
      if (!sharedPage) throw new Error("Browser failed to launch.");
      currentLocale = locale;
      const footerElement = await PublicSiteFooter({
        localePreference: guestPreference,
      });
      const { prelude } = await prerender(
        <>
          {footerElement}
          <div className="bg-navy-blue px-4 pb-8 text-white">
            {installDecisions.map((decision) => (
              <AppInstallOffer
                key={decision}
                decision={decision}
                locale={locale}
                onInstallWebApp={() => undefined}
              />
            ))}
          </div>
        </>
      );
      const html = await new Response(prelude).text();

      for (const { fontSize, width } of viewports) {
        await sharedPage.setViewportSize({ height: 740, width });
        await sharedPage.setContent(
          `<!doctype html><html lang="${locale}" style="${localeFontStyle(locale)}"><head><meta charset="utf-8"><style>${appStyles}
          html { font-size: ${fontSize}px !important; }</style></head><body>${html}</body></html>`
        );
        await sharedPage.evaluate(async () => {
          await document.fonts.ready;
        });

        const fit = await measurePageTextFit(sharedPage, {
          checkAllBoxes: true,
          minParagraphWidthEm: 6,
          rootSelector: "body",
        });

        expect({ fontSize, width, ...fit }).toEqual({
          docOverflow: 0,
          fontSize,
          problems: [],
          width,
        });
      }
    }
  );
}
