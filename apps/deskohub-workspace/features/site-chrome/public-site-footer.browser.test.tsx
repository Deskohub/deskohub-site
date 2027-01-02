import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Browser, chromium } from "@playwright/test";
import type { ComponentProps } from "react";
import { prerender } from "react-dom/static";
import type { LocalePreferenceSaving } from "@/features/account/switch-locale";
import { type Locale, locales } from "@/features/i18n";
import { AppInstallOffer } from "@/features/mobile-distribution/app-install-call-to-action";
import {
  nextFontLocal,
  nextFontLocalFaces,
} from "@/shared/testing/next-font-local.test-utils";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { compileWorkspaceAppStyles } from "@/shared/testing/workspace-app-styles.test-utils";

const appDirectory = resolve(import.meta.dir, "../..");
const localeFontsDirectory = join(appDirectory, "features/i18n");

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
  Object.entries({
    ...languageNameFontStyle,
    ...getLocaleFontStyle(locale, '"Sculpin"'),
  })
    .map(
      ([property, value]) =>
        `${property}: ${String(value).replaceAll('"', "&quot;")}`
    )
    .join("; ");

const guestPreference: LocalePreferenceSaving = {
  signedIn: Promise.resolve(false),
  save: () => Promise.resolve(),
};

const chromiumAvailable = await playwrightChromiumAvailable();
let browser: Browser | undefined;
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
});

afterAll(async () => {
  await browser?.close();
});

for (const locale of locales) {
  test.skipIf(!chromiumAvailable)(
    `keeps the footer inside 360px at 200% text (${locale})`,
    async () => {
      if (!browser) throw new Error("Browser failed to launch.");
      currentLocale = locale;
      const footerElement = await PublicSiteFooter({
        localePreference: guestPreference,
      });
      const { prelude } = await prerender(
        <>
          {footerElement}
          <div className="bg-navy-blue px-4 text-white">
            <AppInstallOffer
              decision="download-android"
              locale={locale}
              onInstallWebApp={() => undefined}
            />
          </div>
        </>
      );
      const html = await new Response(prelude).text();

      const page = await browser.newPage({
        reducedMotion: "reduce",
        viewport: { height: 740, width: 360 },
      });
      try {
        await page.setContent(
          `<!doctype html><html lang="${locale}" style="${localeFontStyle(locale)}"><head><meta charset="utf-8"><style>${appStyles}
          html { font-size: 200% !important; }</style></head><body>${html}</body></html>`
        );
        await page.evaluate(async () => {
          await document.fonts.ready;
        });

        const overflow = await page.evaluate(() => {
          const width = document.documentElement.clientWidth;
          const outside: string[] = [];
          for (const element of document.querySelectorAll("body *")) {
            const rect = element.getBoundingClientRect();
            if (rect.width <= 1 || rect.height <= 1) continue;
            if (rect.left < -1.5 || rect.right > width + 1.5) {
              outside.push(
                `${element.tagName.toLowerCase()}:${Math.round(rect.right - width)}:${element.textContent?.trim().slice(0, 30) ?? ""}`
              );
            }
          }
          return {
            docOverflow: document.documentElement.scrollWidth - width,
            outside: outside.slice(0, 6),
          };
        });

        expect(overflow).toEqual({ docOverflow: 0, outside: [] });
      } finally {
        await page.close();
      }
    }
  );
}
