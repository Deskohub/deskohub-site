import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { readFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type Browser, chromium } from "@playwright/test";
import type { ComponentProps, ReactNode } from "react";
import { prerender } from "react-dom/static";
import { type Locale, locales } from "@/features/i18n";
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

const { getLocaleFontStyle, languageNameFontStyle } = await import(
  "@/features/i18n/locale-fonts"
);
const { LandingPageLocationMapSection } = await import(
  "./landing-page-location-map-section"
);
const { LandingPageOfferingSection } = await import(
  "./landing-page-offering-section"
);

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
  for (const width of [360, 390] as const) {
    test.skipIf(!chromiumAvailable)(
      `clips no offering text or booking and maps buttons at ${width}px (${locale})`,
      async () => {
        if (!browser) throw new Error("Browser failed to launch.");
        const offering = await LandingPageOfferingSection({ locale });
        const { prelude } = await prerender(
          <main className="overflow-x-clip bg-navy-blue">
            <LandingPageLocationMapSection
              locale={locale}
              locationMapSectionId="location-map"
            />
            {offering}
          </main>
        );
        const html = await new Response(prelude).text();

        const page = await browser.newPage({
          reducedMotion: "reduce",
          viewport: { height: 844, width },
        });
        try {
          await page.setContent(
            `<!doctype html><html lang="${locale}" style="${localeFontStyle(locale)}"><head><meta charset="utf-8"><style>${appStyles}</style></head><body>${html}</body></html>`
          );
          await page.evaluate(async () => {
            await document.fonts.ready;
          });

          const clipped = await page.evaluate(() => {
            const viewportWidth = document.documentElement.clientWidth;
            const problems: string[] = [];

            const checkBounds = (
              element: Element,
              left: number,
              right: number
            ) => {
              if (left < -1.5 || right > viewportWidth + 1.5) {
                problems.push(
                  `viewport:${element.tagName.toLowerCase()}:${Math.round(Math.max(right - viewportWidth, -left))}:${element.textContent?.trim().slice(0, 30) ?? ""}`
                );
              }
              for (
                let parent = element.parentElement;
                parent && parent !== document.body;
                parent = parent.parentElement
              ) {
                if (!/hidden|clip/.test(getComputedStyle(parent).overflowX)) {
                  continue;
                }
                const box = parent.getBoundingClientRect();
                if (left < box.left - 2 || right > box.right + 2) {
                  problems.push(
                    `clip:${element.tagName.toLowerCase()}:${Math.round(Math.max(right - box.right, box.left - left))}:${element.textContent?.trim().slice(0, 30) ?? ""}`
                  );
                }
                break;
              }
            };

            for (const element of document.querySelectorAll("main *")) {
              if (
                !element.checkVisibility({ visibilityProperty: true }) ||
                element.closest(".sr-only,[aria-hidden=true]")
              ) {
                continue;
              }
              if (/^(A|BUTTON)$/.test(element.tagName)) {
                const rect = element.getBoundingClientRect();
                if (rect.width > 1 && rect.height > 1) {
                  checkBounds(element, rect.left, rect.right);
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
                    if (
                      !owner ||
                      owner.closest(".sr-only,[aria-hidden=true]")
                    ) {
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
              const textNodes = [...element.childNodes].filter(
                (node) => node.nodeType === 3 && node.textContent?.trim()
              );
              if (textNodes.length > 0) {
                const rects = textNodes.map((node) => {
                  const range = document.createRange();
                  range.selectNodeContents(node);
                  return range.getBoundingClientRect();
                });
                const left = Math.min(...rects.map((rect) => rect.left));
                const right = Math.max(...rects.map((rect) => rect.right));
                checkBounds(element, left, right);
              }
            }

            return {
              docOverflow: document.documentElement.scrollWidth - viewportWidth,
              problems: problems.slice(0, 8),
            };
          });

          expect(clipped).toEqual({ docOverflow: 0, problems: [] });
        } finally {
          await page.close();
        }
      }
    );
  }
}
