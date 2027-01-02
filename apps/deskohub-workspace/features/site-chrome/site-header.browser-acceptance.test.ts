import { afterAll, beforeAll, expect, mock, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { type Locale, locales, m } from "@/features/i18n";
import { languageNames } from "@/features/i18n/language-labels";
import { browserModuleStubPlugin } from "@/shared/testing/browser-module-stubs.test-utils";
import {
  nextFontLocal,
  nextFontLocalFaces,
} from "@/shared/testing/next-font-local.test-utils";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { compileWorkspaceAppStyles } from "@/shared/testing/workspace-app-styles.test-utils";
import { expectAccessibleLanguageMenu } from "./language-menu.browser.test-utils";

const appDirectory = resolve(import.meta.dir, "../..");
const localeFontsDirectory = join(appDirectory, "features/i18n");

mock.module("next/font/local", () => nextFontLocal);
const { getLocaleFontStyle, languageNameFontStyle } = await import(
  "@/features/i18n/locale-fonts"
);

// The font custom properties the locale layout puts on `<html>`.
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
const mobileViewport = { height: 812, width: 375 } as const;
const desktopViewport = { height: 900, width: 1440 } as const;
const narrowDesktopViewport = { height: 800, width: 1280 } as const;
const shortMobileViewport = { height: 600, width: 375 } as const;
// The narrowest supported phone up to the largest common one, and a portrait
// tablet, all of which keep the menu button. Below 360px the contact button
// moves from the bar into the menu.
const handheldWidths = [320, 360, 390, 430, 768] as const;
const contactBarMinWidth = 360;
// Widths on each side of the `sm`, `xl` and `2xl` breakpoints, where the
// language menu button gains or drops its language name.
const languageTriggerWidths = [390, 640, 1024, 1280, 1440, 1536] as const;
// Phones get a round icon button. The full header's button is round beside
// the desktop navigation from `xl` to `2xl` too.
const showsIconOnlyLanguageTrigger = (variant: HeaderVariant, width: number) =>
  width < 640 || (variant === "full" && width >= 1280 && width < 1536);
// Small laptops, the `xl` breakpoint where the full header adds its desktop
// navigation and language switcher, and a common desktop.
const desktopWidths = [1024, 1280, 1440] as const;
const headerVariants = ["full", "minimal"] as const;
type HeaderVariant = (typeof headerVariants)[number];
type AccountSession = "signed-in" | "signed-out";
const desktopHeaders = [
  {
    name: "full header signed out",
    variant: "full",
    session: "signed-out",
    administrator: false,
  },
  {
    name: "full header on the signed-in account page",
    variant: "full",
    session: "signed-in",
    administrator: false,
  },
  {
    name: "full header for an administrator on the account page",
    variant: "full",
    session: "signed-in",
    administrator: true,
  },
  {
    name: "minimal header",
    variant: "minimal",
    session: "signed-out",
    administrator: false,
  },
] as const satisfies readonly {
  readonly administrator: boolean;
  readonly name: string;
  readonly session: AccountSession;
  readonly variant: HeaderVariant;
}[];
const harnessOrigin = "http://site-header.test";

// The harness runs outside a Next.js app, so the router-bound modules render
// plain elements.
const nextModuleStubs: Readonly<Record<string, string>> = {
  "next/image": `
    import { createElement } from "react";
    export default function Image({ src, alt, width, height, priority: _priority, ...props }) {
      return createElement("img", { ...props, alt, height, src, width });
    }
  `,
  "next/link": `
    import { createElement } from "react";
    export default function Link({ href, onNavigate: _onNavigate, prefetch: _prefetch, scroll: _scroll, ...props }) {
      return createElement("a", { ...props, href: String(href) });
    }
  `,
  "next/navigation": `
    export const usePathname = () => window.location.pathname;
    export const useSearchParams = () => new URLSearchParams();
  `,
};

// Static image imports keep their real dimensions.
const svgImagePlugin: Bun.BunPlugin = {
  name: "site-header-svg-images",
  setup(build) {
    build.onLoad({ filter: /\.svg$/ }, async (args) => {
      const svg = await readFile(args.path, "utf8");
      const viewBox = /viewBox="[\d.]+ [\d.]+ ([\d.]+) ([\d.]+)"/.exec(svg);
      if (!viewBox) throw new Error(`${args.path} has no viewBox.`);
      return {
        contents: `export default ${JSON.stringify({
          height: Number(viewBox[2]),
          src: `data:image/svg+xml;base64,${Buffer.from(svg).toString("base64")}`,
          width: Number(viewBox[1]),
        })};`,
        loader: "js",
      };
    });
  },
};

const chromiumAvailable = await playwrightChromiumAvailable();
let browser: Browser | undefined;
let buildDirectory = "";
let browserBundlePath = "";
let appStyles = "";

beforeAll(async () => {
  if (!chromiumAvailable) return;
  buildDirectory = await mkdtemp(join(tmpdir(), "site-header-browser-"));
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "site-header.browser-harness.tsx")],
    format: "iife",
    minify: true,
    naming: "site-header-harness.js",
    outdir: buildDirectory,
    plugins: [browserModuleStubPlugin(nextModuleStubs), svgImagePlugin],
    target: "browser",
  });
  if (!build.success) {
    throw new Error(build.logs.map(({ message }) => message).join("\n"));
  }
  browserBundlePath = join(buildDirectory, "site-header-harness.js");

  const brandFont = await readFile(
    join(appDirectory, "assets/fonts/Sculpin/regular.woff2")
  );
  // Production text widths come from the brand font that next/font injects
  // and the faces `features/i18n/locale-fonts.ts` adds for a locale's script,
  // declared here from the same calls.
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

  // Desktop cases need classic scrollbars, which headless Chromium hides.
  browser = await chromium.launch({
    headless: true,
    ignoreDefaultArgs: ["--hide-scrollbars"],
  });
});

afterAll(async () => {
  await browser?.close();
  if (buildDirectory)
    await rm(buildDirectory, { force: true, recursive: true });
});

type SiteHeaderPageOptions = {
  // A signed-in administrator also gets the admin entry.
  readonly administrator?: boolean;
  // Mounts a real focusable control after the header to test Tab exit.
  readonly afterControl?: boolean;
  // Enables touch input on the browser page for tap checks.
  readonly hasTouch?: boolean;
  // Controls `prefers-reduced-motion` when checking live CSS transitions.
  readonly reducedMotion?: "no-preference" | "reduce";
  // A long desktop page reserves a classic scrollbar, so the header is
  // narrower than the media queries' viewport width.
  readonly scrollbar?: boolean;
  // A signed-in customer is shown on their account page, where the header
  // marks the account link as the current page.
  readonly session?: AccountSession;
  readonly teamTableEnabled?: boolean;
  readonly textScale?: 100 | 200;
  readonly variant?: HeaderVariant;
};

const openSiteHeader = async (
  locale: Locale,
  viewport: { readonly height: number; readonly width: number },
  {
    administrator = false,
    afterControl = false,
    hasTouch = false,
    reducedMotion = "reduce",
    scrollbar = false,
    session = "signed-out",
    teamTableEnabled = true,
    textScale = 100,
    variant = "full",
  }: SiteHeaderPageOptions = {}
) => {
  if (!browser) throw new Error("The SiteHeader browser has not launched.");
  const page = await browser.newPage({
    hasTouch,
    reducedMotion,
    viewport,
  });
  // The header reads the current page from the URL, so the harness is served
  // at the page it stands in for.
  await page.route(`${harnessOrigin}/**`, (route) =>
    route.fulfill({
      body: `<!doctype html><html lang="${locale}" style="${localeFontStyle(locale)}"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"></head><body><div id="site-header-test-root" data-locale="${locale}" data-administrator="${administrator}" data-after-control="${afterControl}" data-session="${session}" data-team-table-enabled="${teamTableEnabled}" data-variant="${variant}"></div></body></html>`,
      contentType: "text/html",
    })
  );
  await page.goto(
    `${harnessOrigin}/${locale}${session === "signed-in" ? "/account" : ""}`
  );
  await page.addStyleTag({ content: appStyles });
  if (scrollbar) {
    await page.addStyleTag({ content: "html { overflow-y: scroll; }" });
  }
  if (textScale !== 100) {
    await page.addStyleTag({
      content: `html { font-size: ${textScale}% !important; }`,
    });
  }
  await page.addScriptTag({ path: browserBundlePath });
  await page.getByRole("banner").waitFor();
  if (administrator) {
    // The mobile layouts hide both admin links until the menu opens.
    await page
      .locator(`a[href="/${locale}/admin"]`)
      .first()
      .waitFor({ state: "attached" });
  }
  await page.evaluate(async () => {
    await document.fonts.ready;
    await Promise.all(
      Array.from(document.images, (image) => image.decode().catch(() => {}))
    );
  });
  return page;
};

// The header is fixed, so its overflow would not widen the document; every
// rendered header element has to fit inside the viewport, which excludes a
// classic scrollbar, instead. A squeezed desktop row pushes its controls into
// its padding before they leave the viewport, so desktop checks keep them
// inside the padding too.
const readHorizontalOverflow = (page: Page) =>
  page.evaluate(() => {
    const viewportWidth = document.documentElement.clientWidth;
    const header = document.querySelector("header");
    const row = header?.firstElementChild;
    if (!(header && row)) throw new Error("The site header is missing.");
    const rowStyle = getComputedStyle(row);
    const rowRect = row.getBoundingClientRect();
    const rowContentLeft =
      rowRect.left + Number.parseFloat(rowStyle.paddingLeft);
    const rowContentRight =
      rowRect.right - Number.parseFloat(rowStyle.paddingRight);
    const overflowingElements = (
      elements: Iterable<Element>,
      left: number,
      right: number
    ) =>
      Array.from(elements)
        .filter((element) =>
          element.checkVisibility({ visibilityProperty: true })
        )
        .filter((element) => {
          const rect = element.getBoundingClientRect();
          return (
            rect.width > 0 && (rect.left < left - 1 || rect.right > right + 1)
          );
        })
        .map((element) => element.outerHTML.slice(0, 120));
    return {
      documentOverflow:
        document.documentElement.scrollWidth - window.innerWidth,
      outsideRowPadding: overflowingElements(
        row.querySelectorAll("*"),
        rowContentLeft,
        rowContentRight
      ),
      outsideViewport: overflowingElements(
        [header, ...header.querySelectorAll("*")],
        0,
        viewportWidth
      ),
    };
  });

const expectNoHorizontalOverflow = async (
  page: Page,
  { insideRowPadding = false } = {}
) => {
  const overflow = await readHorizontalOverflow(page);
  expect(overflow.outsideViewport).toEqual([]);
  if (insideRowPadding) expect(overflow.outsideRowPadding).toEqual([]);
  expect(overflow.documentOverflow).toBeLessThanOrEqual(0);
};

// Every visible label inside a header control, mobile menu item, or language
// menu item has to stay inside its control's content box (inside padding and
// border), not only inside the viewport.
const readLabelPaddingOverflows = (page: Page, selector: string) =>
  page.evaluate((selector) => {
    const violations: string[] = [];
    for (const control of document.querySelectorAll(selector)) {
      if (!control.checkVisibility({ visibilityProperty: true })) continue;
      const box = control.getBoundingClientRect();
      if (box.width <= 1 || box.height <= 1) continue;
      const style = getComputedStyle(control);
      const contentLeft =
        box.left +
        Number.parseFloat(style.borderLeftWidth) +
        Number.parseFloat(style.paddingLeft);
      const contentRight =
        box.right -
        Number.parseFloat(style.borderRightWidth) -
        Number.parseFloat(style.paddingRight);

      const walker = document.createTreeWalker(control, NodeFilter.SHOW_TEXT);
      for (
        let node = walker.nextNode();
        node !== null;
        node = walker.nextNode()
      ) {
        const text = node.textContent?.trim();
        if (!text) continue;
        const owner = node.parentElement;
        if (!owner || owner.closest(".sr-only,[aria-hidden=true]")) continue;
        if (!owner.checkVisibility({ visibilityProperty: true })) continue;
        const range = document.createRange();
        range.selectNodeContents(node);
        const textRect = range.getBoundingClientRect();
        if (textRect.width <= 0) continue;
        const leftOver = contentLeft - textRect.left;
        const rightOver = textRect.right - contentRight;
        if (leftOver > 1.5 || rightOver > 1.5) {
          violations.push(
            `${control.tagName.toLowerCase()}:${Math.round(Math.max(leftOver, rightOver))}px:${text.slice(0, 30)}`
          );
        }
      }
    }
    return violations;
  }, selector);

const expectLabelsInsidePadding = async (page: Page, selector: string) => {
  expect(await readLabelPaddingOverflows(page, selector)).toEqual([]);
};

const languageMenuTrigger = (page: Page) =>
  page.getByRole("banner").locator("[data-language-menu-trigger]");

const readLanguageTriggerLayout = (page: Page) =>
  languageMenuTrigger(page).evaluate((trigger) => {
    const name = trigger.querySelector("span[lang]");
    const rect = trigger.getBoundingClientRect();
    return {
      height: rect.height,
      name:
        name instanceof HTMLElement && name.checkVisibility()
          ? name.innerText
          : null,
      width: rect.width,
    };
  });

// The visible copies of the contact button, in the bar or the open menu.
const readVisibleContactLinks = (page: Page, locale: Locale) =>
  page
    .locator(`header a[href="/${locale}/reservation/cowork"]`)
    .filter({ visible: true })
    .evaluateAll((links) =>
      links.map((link) => {
        const rect = link.getBoundingClientRect();
        return {
          inMenu: link.closest("#site-header-mobile-menu") !== null,
          left: rect.left,
          right: rect.right,
        };
      })
    );

// Each desktop navigation label has to stay on one line.
const readWrappedNavigationLabels = (page: Page, navigationLabel: string) =>
  page.evaluate((navigationLabel) => {
    const navigation = document.querySelector(
      `nav[aria-label="${navigationLabel}"]`
    );
    if (!navigation) throw new Error("The primary navigation is missing.");
    return Array.from(navigation.querySelectorAll("a"))
      .filter(
        (link) =>
          link.getBoundingClientRect().height >
          Number.parseFloat(getComputedStyle(link).lineHeight) * 1.5
      )
      .map((link) => link.textContent);
  }, navigationLabel);

// The horizontal logo's resolved zoom and its box against the home link's.
const readHorizontalLogoLayout = (page: Page) =>
  page.evaluate(() => {
    const link = document.querySelector(
      'header a[aria-label="Deskohub Workspace"]'
    );
    const logo = link?.querySelector(":scope > span:last-child > div");
    if (!(link && logo instanceof HTMLElement)) {
      throw new Error("The horizontal site header logo is missing.");
    }
    const linkBox = link.getBoundingClientRect();
    const logoBox = logo.getBoundingClientRect();
    return {
      linkLeft: linkBox.left,
      linkWidth: linkBox.width,
      logoLeft: logoBox.left,
      logoWidth: logoBox.width,
      zoom: getComputedStyle(logo).zoom,
    };
  });

const readHeaderHeights = (page: Page) =>
  page.evaluate(() => {
    const header = document.querySelector("header");
    if (!header) throw new Error("The site header is missing.");
    const probe = document.createElement("div");
    probe.style.height = "var(--site-header-height)";
    document.body.append(probe);
    const variable = probe.getBoundingClientRect().height;
    probe.remove();
    return { header: header.getBoundingClientRect().height, variable };
  });

for (const locale of locales) {
  for (const variant of headerVariants) {
    for (const width of handheldWidths) {
      test.skipIf(!chromiumAvailable)(
        `fits the ${variant} header on a ${width}px screen (${locale})`,
        async () => {
          const page = await openSiteHeader(
            locale,
            { height: 844, width },
            { variant }
          );
          try {
            // The language menu stays in the bar at every width.
            expect(await languageMenuTrigger(page).isVisible()).toBe(true);
            await expectNoHorizontalOverflow(page);
            await expectLabelsInsidePadding(page, "header a, header button");
          } finally {
            await page.close();
          }
        }
      );
    }
  }

  for (const { administrator, name, session, variant } of desktopHeaders) {
    for (const width of desktopWidths) {
      test.skipIf(!chromiumAvailable)(
        `fits the ${name} on a ${width}px desktop with a scrollbar (${locale})`,
        async () => {
          const page = await openSiteHeader(
            locale,
            { height: 900, width },
            { administrator, scrollbar: true, session, variant }
          );
          try {
            if (session === "signed-in") {
              // The mobile menu's copy has a visible label instead.
              const currentPageLink = page.locator(
                'header a[aria-current="page"][aria-label]'
              );
              await currentPageLink.waitFor();
              expect(await currentPageLink.getAttribute("aria-label")).toBe(
                m.accountNavLabel({}, { locale })
              );
            }
            if (administrator) {
              expect(
                await page
                  .getByRole("link", {
                    exact: true,
                    name: m.siteHeaderAdminLabel({}, { locale }),
                  })
                  .first()
                  .isVisible()
              ).toBe(true);
            }
            await expectNoHorizontalOverflow(page, { insideRowPadding: true });
          } finally {
            await page.close();
          }
        }
      );
    }
  }

  test.skipIf(!chromiumAvailable)(
    `shows the primary navigation without a menu button on desktop (${locale})`,
    async () => {
      const page = await openSiteHeader(locale, desktopViewport);
      try {
        await expectNoHorizontalOverflow(page, { insideRowPadding: true });
        expect(
          await page
            .getByRole("navigation", {
              exact: true,
              name: m.primaryNavigationLabel({}, { locale }),
            })
            .isVisible()
        ).toBe(true);
        expect(
          await page
            .getByRole("button", {
              exact: true,
              name: m.openNavigationMenuLabel({}, { locale }),
            })
            .isVisible()
        ).toBe(false);
      } finally {
        await page.close();
      }
    }
  );

  test.skipIf(!chromiumAvailable)(
    `fits the mobile header and toggles the menu it controls (${locale})`,
    async () => {
      const page = await openSiteHeader(locale, mobileViewport);
      try {
        const primaryNavigation = page.getByRole("navigation", {
          exact: true,
          name: m.primaryNavigationLabel({}, { locale }),
        });
        const mobileNavigation = page.getByRole("navigation", {
          exact: true,
          name: m.mobilePrimaryNavigationLabel({}, { locale }),
        });
        const menuButton = page.getByRole("button", {
          exact: true,
          name: m.openNavigationMenuLabel({}, { locale }),
        });

        await expectNoHorizontalOverflow(page);
        expect(await primaryNavigation.isVisible()).toBe(false);
        expect(await menuButton.isVisible()).toBe(true);
        expect(await menuButton.getAttribute("aria-expanded")).toBe("false");
        expect(await mobileNavigation.isVisible()).toBe(false);

        const controlledId = await menuButton.getAttribute("aria-controls");
        expect(controlledId).toBeTruthy();
        const controlledMenu = page.locator(`[id="${controlledId}"]`);
        expect(await controlledMenu.count()).toBe(1);

        await menuButton.click();
        const closeButton = page.getByRole("button", {
          exact: true,
          name: m.closeNavigationMenuLabel({}, { locale }),
        });
        await closeButton.waitFor();
        expect(await closeButton.getAttribute("aria-expanded")).toBe("true");
        expect(await closeButton.getAttribute("aria-controls")).toBe(
          controlledId
        );
        await controlledMenu.getByRole("navigation").waitFor();
        expect(
          await controlledMenu
            .getByRole("navigation", {
              exact: true,
              name: m.mobilePrimaryNavigationLabel({}, { locale }),
            })
            .isVisible()
        ).toBe(true);
        await expectNoHorizontalOverflow(page);

        await closeButton.click();
        await menuButton.waitFor();
        expect(await menuButton.getAttribute("aria-expanded")).toBe("false");
        await mobileNavigation.waitFor({ state: "hidden" });
      } finally {
        await page.close();
      }
    }
  );

  test.skipIf(!chromiumAvailable)(
    `hides the admin entry from a customer (${locale})`,
    async () => {
      const page = await openSiteHeader(locale, desktopViewport);
      try {
        expect(
          await page
            .getByRole("link", { name: m.siteHeaderAdminLabel({}, { locale }) })
            .count()
        ).toBe(0);
        expect(await readHeaderHeights(page)).toEqual({
          header: 96,
          variable: 96,
        });
      } finally {
        await page.close();
      }
    }
  );

  for (const viewport of [narrowDesktopViewport, desktopViewport]) {
    for (const administrator of [false, true]) {
      const state = administrator ? "an administrator" : "a customer";
      test.skipIf(!chromiumAvailable)(
        `keeps every desktop label on one line for ${state} at ${viewport.width}px (${locale})`,
        async () => {
          // A long page's classic scrollbar leaves the header the least room.
          const page = await openSiteHeader(locale, viewport, {
            administrator,
            scrollbar: true,
          });
          try {
            await expectNoHorizontalOverflow(page, { insideRowPadding: true });
            expect(
              await readWrappedNavigationLabels(
                page,
                m.primaryNavigationLabel({}, { locale })
              )
            ).toEqual([]);
            if (administrator) {
              // The desktop button comes first. Beside the navigation it
              // keeps only its icon, and its label stays its accessible name.
              const adminButton = page
                .getByRole("link", {
                  exact: true,
                  name: m.siteHeaderAdminLabel({}, { locale }),
                })
                .first();
              expect(await adminButton.isVisible()).toBe(true);
              expect(
                (await adminButton.boundingBox())?.width
              ).toBeLessThanOrEqual(40);
            }
          } finally {
            await page.close();
          }
        }
      );
    }
  }

  test.skipIf(!chromiumAvailable)(
    `fits the desktop and mobile navigation with Team Table disabled (${locale})`,
    async () => {
      const page = await openSiteHeader(locale, narrowDesktopViewport, {
        administrator: true,
        scrollbar: true,
        session: "signed-in",
        teamTableEnabled: false,
      });
      const tableLink = page.locator(
        `header a[href="/${locale}/reservation/table"]`
      );
      const navigationLabel = m.primaryNavigationLabel({}, { locale });
      try {
        await expectNoHorizontalOverflow(page, { insideRowPadding: true });
        expect(
          await readWrappedNavigationLabels(page, navigationLabel)
        ).toEqual([]);
        expect(await tableLink.count()).toBe(0);

        await page.setViewportSize(desktopViewport);
        await expectNoHorizontalOverflow(page, { insideRowPadding: true });
        expect(
          await readWrappedNavigationLabels(page, navigationLabel)
        ).toEqual([]);

        await page.setViewportSize(mobileViewport);
        await page
          .getByRole("button", {
            exact: true,
            name: m.openNavigationMenuLabel({}, { locale }),
          })
          .click();
        await page
          .getByRole("navigation", {
            exact: true,
            name: m.mobilePrimaryNavigationLabel({}, { locale }),
          })
          .waitFor();
        expect(await tableLink.count()).toBe(0);
        await expectNoHorizontalOverflow(page);
      } finally {
        await page.close();
      }
    }
  );

  for (const viewport of [narrowDesktopViewport, desktopViewport]) {
    for (const variant of headerVariants) {
      // Only the full header shrinks its logo further beside the navigation,
      // and only below 2xl.
      const zoom = variant === "full" && viewport.width < 1536 ? "0.7" : "0.8";
      test.skipIf(!chromiumAvailable)(
        `zooms the ${variant} header logo to ${zoom} at ${viewport.width}px (${locale})`,
        async () => {
          const page = await openSiteHeader(locale, viewport, { variant });
          try {
            const layout = await readHorizontalLogoLayout(page);
            expect(layout.zoom).toBe(zoom);
            // The zoomed logo reserves no width beyond what it draws.
            expect(layout.logoWidth).toBeCloseTo(layout.linkWidth, 1);
            expect(layout.logoLeft).toBeCloseTo(layout.linkLeft, 1);
          } finally {
            await page.close();
          }
        }
      );
    }
  }

  test.skipIf(!chromiumAvailable)(
    `keeps the administrator's header at the bar height (${locale})`,
    async () => {
      const page = await openSiteHeader(locale, desktopViewport, {
        administrator: true,
      });
      try {
        expect(await readHeaderHeights(page)).toEqual({
          header: 96,
          variable: 96,
        });
      } finally {
        await page.close();
      }
    }
  );

  test.skipIf(!chromiumAvailable)(
    `keeps the administrator's mobile menu reachable in a short screen (${locale})`,
    async () => {
      const page = await openSiteHeader(locale, shortMobileViewport, {
        administrator: true,
      });
      try {
        await expectNoHorizontalOverflow(page);

        await page
          .getByRole("button", {
            exact: true,
            name: m.openNavigationMenuLabel({}, { locale }),
          })
          .click();
        const menu = page.locator("#site-header-mobile-menu");
        await menu
          .getByRole("link", {
            exact: true,
            name: m.siteHeaderAdminLabel({}, { locale }),
          })
          .waitFor();

        const menuBox = await menu.boundingBox();
        if (!menuBox) throw new Error("The mobile menu is not rendered.");
        expect(menuBox.y + menuBox.height).toBeLessThanOrEqual(
          shortMobileViewport.height + 1
        );
        // The language menu lives in the bar, not in this menu.
        expect(await menu.locator("a[hreflang]").count()).toBe(0);

        const lastLink = menu.getByRole("link").last();
        await lastLink.scrollIntoViewIfNeeded();
        const lastLinkBox = await lastLink.boundingBox();
        if (!lastLinkBox) throw new Error("The last menu link is missing.");
        expect(lastLinkBox.y).toBeGreaterThanOrEqual(menuBox.y);
        expect(lastLinkBox.y + lastLinkBox.height).toBeLessThanOrEqual(
          shortMobileViewport.height + 1
        );
      } finally {
        await page.close();
      }
    }
  );

  for (const width of [320, 360, 390, 768] as const) {
    const inBar = width >= contactBarMinWidth;
    test.skipIf(!chromiumAvailable)(
      `shows the contact button ${inBar ? "in the bar" : "in the menu"} at ${width}px (${locale})`,
      async () => {
        const page = await openSiteHeader(locale, { height: 844, width });
        try {
          const barContactLinks = await readVisibleContactLinks(page, locale);
          expect(barContactLinks.map(({ inMenu }) => inMenu)).toEqual(
            inBar ? [false] : []
          );

          await page
            .getByRole("button", {
              exact: true,
              name: m.openNavigationMenuLabel({}, { locale }),
            })
            .click();
          await page
            .getByRole("button", {
              exact: true,
              name: m.closeNavigationMenuLabel({}, { locale }),
            })
            .waitFor();
          const contactLinks = await readVisibleContactLinks(page, locale);
          // Exactly one copy shows: the bar's, or the menu's below 360px.
          expect(contactLinks.map(({ inMenu }) => inMenu)).toEqual([!inBar]);
          for (const { left, right } of contactLinks) {
            expect(left).toBeGreaterThanOrEqual(0);
            expect(right).toBeLessThanOrEqual(width);
          }
          await expectNoHorizontalOverflow(page);
          await expectLabelsInsidePadding(page, "header a, header button");
        } finally {
          await page.close();
        }
      }
    );
  }

  for (const variant of headerVariants) {
    test.skipIf(!chromiumAvailable)(
      `names the language in the ${variant} header's menu button where it has room (${locale})`,
      async () => {
        const page = await openSiteHeader(
          locale,
          { height: 900, width: languageTriggerWidths[0] },
          { variant }
        );
        try {
          for (const width of languageTriggerWidths) {
            await page.setViewportSize({ height: 900, width });
            const layout = await readLanguageTriggerLayout(page);
            if (showsIconOnlyLanguageTrigger(variant, width)) {
              expect({ viewport: width, ...layout }).toEqual({
                height: 40,
                name: null,
                viewport: width,
                width: 40,
              });
            } else {
              expect({ name: layout.name, viewport: width }).toEqual({
                name: languageNames[locale],
                viewport: width,
              });
              expect(layout.width).toBeGreaterThan(layout.height);
            }
          }
        } finally {
          await page.close();
        }
      }
    );
  }

  for (const viewport of [mobileViewport, desktopViewport]) {
    test.skipIf(!chromiumAvailable)(
      `opens the language menu from the keyboard at ${viewport.width}px (${locale})`,
      async () => {
        const page = await openSiteHeader(locale, viewport);
        try {
          await expectAccessibleLanguageMenu(page, {
            currentLocale: locale,
            // The harness stands in for the home page.
            hrefFor: (other) => `/${other}`,
            region: "header",
            trigger: languageMenuTrigger(page),
            triggerLabel: m.languageMenuTriggerLabel(
              { language: languageNames[locale] },
              { locale }
            ),
          });
        } finally {
          await page.close();
        }
      }
    );
  }

  for (const { administrator, name, session, variant } of [
    {
      administrator: false,
      name: "full header signed out",
      session: "signed-out",
      variant: "full",
    },
    {
      administrator: false,
      name: "full header signed in",
      session: "signed-in",
      variant: "full",
    },
    {
      administrator: true,
      name: "full header for an administrator",
      session: "signed-in",
      variant: "full",
    },
    {
      administrator: false,
      name: "minimal header",
      session: "signed-out",
      variant: "minimal",
    },
  ] as const) {
    test.skipIf(!chromiumAvailable)(
      `keeps the ${name} inside 360px and at most 112px tall at 200% text (${locale})`,
      async () => {
        const page = await openSiteHeader(
          locale,
          { height: 740, width: 360 },
          { administrator, session, textScale: 200, variant }
        );
        try {
          const heights = await readHeaderHeights(page);
          expect(heights.header).toBeLessThanOrEqual(112);
          expect(heights.variable).toBe(heights.header);

          expect(await languageMenuTrigger(page).isVisible()).toBe(true);
          await expectNoHorizontalOverflow(page);
          await expectLabelsInsidePadding(page, "header a, header button");

          if (variant === "full") {
            expect(await readVisibleContactLinks(page, locale)).toEqual([]);

            const menuButton = page.getByRole("button", {
              exact: true,
              name: m.openNavigationMenuLabel({}, { locale }),
            });
            await menuButton.click();
            await page
              .getByRole("button", {
                exact: true,
                name: m.closeNavigationMenuLabel({}, { locale }),
              })
              .waitFor();

            const contactLinks = await readVisibleContactLinks(page, locale);
            expect(contactLinks.map(({ inMenu }) => inMenu)).toEqual([true]);
            for (const { left, right } of contactLinks) {
              expect(left).toBeGreaterThanOrEqual(0);
              expect(right).toBeLessThanOrEqual(360);
            }
            await expectNoHorizontalOverflow(page);
            await expectLabelsInsidePadding(page, "header a, header button");

            await page
              .getByRole("button", {
                exact: true,
                name: m.closeNavigationMenuLabel({}, { locale }),
              })
              .click();
          }

          await languageMenuTrigger(page).click();
          const languageMenu = page.locator("[data-locale-switcher]");
          await languageMenu.waitFor();
          const languageMenuBox = await languageMenu.boundingBox();
          if (!languageMenuBox) {
            throw new Error("The language menu popup is missing.");
          }
          expect(languageMenuBox.x).toBeGreaterThanOrEqual(0);
          expect(languageMenuBox.x + languageMenuBox.width).toBeLessThanOrEqual(
            360.5
          );
          await expectLabelsInsidePadding(
            page,
            '[data-locale-switcher] [role="menuitem"]'
          );
        } finally {
          await page.close();
        }
      }
    );
  }
}

for (const { locale, textScale, width } of [
  { locale: "en-US", textScale: 200, width: 360 },
  { locale: "uk-UA", textScale: 200, width: 360 },
  { locale: "en-US", textScale: 100, width: 320 },
  { locale: "uk-UA", textScale: 100, width: 320 },
] as const) {
  test.skipIf(!chromiumAvailable)(
    `closes the mobile menu on Tab exit and Escape while keeping portal and touch usable at ${width}px / ${textScale}% (${locale})`,
    async () => {
      const page = await openSiteHeader(
        locale,
        { height: 740, width },
        { afterControl: true, hasTouch: true, textScale }
      );
      try {
        const toggle = page.locator(
          '[aria-controls="site-header-mobile-menu"]'
        );
        await toggle.focus();
        await page.keyboard.press("Enter");
        await page
          .locator("#site-header-mobile-menu a:visible")
          .first()
          .waitFor();
        expect(await toggle.getAttribute("aria-expanded")).toBe("true");

        // Shift+Tab from the first menu item returns to the toggle and keeps the menu open.
        await page.keyboard.press("Tab");
        expect(
          await page.evaluate(
            () =>
              document.activeElement?.closest("#site-header-mobile-menu") !==
              null
          )
        ).toBe(true);
        await page.keyboard.press("Shift+Tab");
        expect(await toggle.getAttribute("aria-expanded")).toBe("true");
        expect(
          await toggle.evaluate((node) => document.activeElement === node)
        ).toBe(true);

        // Moving focus into the portaled language menu does not close the mobile menu.
        await languageMenuTrigger(page).click();
        const languageMenu = page.locator("[data-locale-switcher]");
        await languageMenu.waitFor();
        expect(await toggle.getAttribute("aria-expanded")).toBe("true");

        // First Escape closes the language menu and returns focus to its trigger;
        // second closes the mobile menu and focuses the menu toggle.
        await page.keyboard.press("Escape");
        await languageMenu.waitFor({ state: "detached" });
        await page.waitForFunction(() =>
          Boolean(
            document.activeElement?.hasAttribute("data-language-menu-trigger")
          )
        );
        expect(await toggle.getAttribute("aria-expanded")).toBe("true");

        await page.keyboard.press("Escape");
        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
        expect(
          await toggle.evaluate((node) => document.activeElement === node)
        ).toBe(true);

        // Re-open with Enter, then Tab past the last menu link to the page control after the header.
        await page.keyboard.press("Enter");
        await page
          .locator("#site-header-mobile-menu a:visible")
          .first()
          .waitFor();
        const menuLinkCount = await page
          .locator("#site-header-mobile-menu a:visible")
          .count();
        for (let step = 0; step <= menuLinkCount; step += 1) {
          await page.keyboard.press("Tab");
        }

        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
        const focusedState = await page.evaluate(() => {
          const active = document.activeElement;
          if (!(active instanceof HTMLElement)) return null;
          const rect = active.getBoundingClientRect();
          const hit = document.elementFromPoint(
            rect.left + rect.width / 2,
            rect.top + rect.height / 2
          );
          return {
            focusVisible: active.matches(":focus-visible"),
            hitByMenu: hit?.closest("#site-header-mobile-menu") !== null,
            hitMatchesActive:
              hit === active || (hit !== null && active.contains(hit)),
            id: active.id,
          };
        });
        expect(focusedState).toEqual({
          focusVisible: true,
          hitByMenu: false,
          hitMatchesActive: true,
          id: "after-header-control",
        });

        // Touch tap still opens and closes the mobile menu cleanly.
        await toggle.tap();
        expect(await toggle.getAttribute("aria-expanded")).toBe("true");
        await toggle.tap();
        expect(await toggle.getAttribute("aria-expanded")).toBe("false");
      } finally {
        await page.close();
      }
    }
  );
}

test.skipIf(!chromiumAvailable)(
  "keeps dismissed mobile menu links out of Tab order during and after the closing animation",
  async () => {
    const page = await openSiteHeader(
      "en-US",
      { height: 740, width: 360 },
      { afterControl: true, reducedMotion: "no-preference", textScale: 200 }
    );
    try {
      const toggle = page.locator('[aria-controls="site-header-mobile-menu"]');
      const menu = page.locator("#site-header-mobile-menu");

      const freezeTransitionMidway = () =>
        menu.evaluate((element) => {
          const animations = element.getAnimations();
          for (const animation of animations) {
            animation.pause();
            animation.currentTime = 100;
          }
          return animations.length;
        });

      const finishTransitions = () =>
        menu.evaluate(async (element) => {
          for (const animation of element.getAnimations()) {
            animation.finish();
          }
          await new Promise<void>((resolve) =>
            requestAnimationFrame(() => resolve())
          );
        });

      const readFocusState = () =>
        page.evaluate(() => {
          const active = document.activeElement;
          return {
            controls: active?.getAttribute("aria-controls") ?? null,
            id: active?.id ?? "",
            inMenu: active?.closest("#site-header-mobile-menu") !== null,
            tag: active?.tagName ?? "",
          };
        });

      // 1. Close with Escape, freeze the 300ms transition mid-flight, then Tab.
      await toggle.focus();
      await page.keyboard.press("Enter");
      await finishTransitions();
      await page.keyboard.press("Escape");
      expect(await freezeTransitionMidway()).toBeGreaterThan(0);
      expect(await toggle.getAttribute("aria-expanded")).toBe("false");
      expect(await menu.getByRole("link").count()).toBe(0);

      await page.keyboard.press("Tab");
      expect(await readFocusState()).toEqual({
        controls: null,
        id: "after-header-control",
        inMenu: false,
        tag: "A",
      });

      await finishTransitions();
      expect(await readFocusState()).toEqual({
        controls: null,
        id: "after-header-control",
        inMenu: false,
        tag: "A",
      });

      // 2. Tab out from the last menu link, freeze closing mid-flight, then Shift+Tab.
      await toggle.focus();
      await page.keyboard.press("Enter");
      await finishTransitions();
      await menu.locator("a").last().focus();
      await page.keyboard.press("Tab");
      expect(await freezeTransitionMidway()).toBeGreaterThan(0);
      expect(await toggle.getAttribute("aria-expanded")).toBe("false");

      await page.keyboard.press("Shift+Tab");
      expect(await readFocusState()).toEqual({
        controls: "site-header-mobile-menu",
        id: "",
        inMenu: false,
        tag: "BUTTON",
      });

      await finishTransitions();
      expect(await readFocusState()).toEqual({
        controls: "site-header-mobile-menu",
        id: "",
        inMenu: false,
        tag: "BUTTON",
      });
    } finally {
      await page.close();
    }
  }
);
