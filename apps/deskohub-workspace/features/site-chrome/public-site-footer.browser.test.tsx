import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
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

        const fit = await sharedPage.evaluate(() => {
          const viewportWidth = document.documentElement.clientWidth;
          const problems: string[] = [];

          const checkTextBounds = (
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

          for (const element of document.querySelectorAll("body *")) {
            if (
              !element.checkVisibility({ visibilityProperty: true }) ||
              element.closest(".sr-only,[aria-hidden=true]")
            ) {
              continue;
            }
            const rect = element.getBoundingClientRect();
            if (rect.width <= 1 || rect.height <= 1) continue;
            if (rect.left < -1.5 || rect.right > viewportWidth + 1.5) {
              problems.push(
                `box:${element.tagName.toLowerCase()}:${Math.round(Math.max(rect.right - viewportWidth, -rect.left))}:${element.textContent?.trim().slice(0, 30) ?? ""}`
              );
            }
            if (/^(A|BUTTON)$/.test(element.tagName)) {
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
          }

          const walker = document.createTreeWalker(
            document.body,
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
            checkTextBounds(
              owner,
              textRect.left,
              textRect.right,
              text.slice(0, 30)
            );
          }

          return {
            docOverflow: document.documentElement.scrollWidth - viewportWidth,
            problems: problems.slice(0, 10),
          };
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
