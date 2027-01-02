import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { type Browser, chromium } from "@playwright/test";
import postcss from "postcss";
import tailwindcss from "tailwindcss";
import { renderOnLocaleRoute } from "@/features/gallery/components/gallery-render.test-utils";
import type { Locale } from "@/features/i18n";
import tailwindConfig from "../../../tailwind.config";
import { menuCategory, menuProduct } from "./menu-catalog.test-utils";
import { MenuSection } from "./menu-section";

const chromiumAvailable = existsSync(chromium.executablePath());
if (!chromiumAvailable && process.env.CI) {
  throw new Error("Install Playwright Chromium before running the Bar tests.");
}

const appRoot = path.resolve(import.meta.dir, "../../..");

const fixtureCategory = menuCategory({
  id: "cocktails",
  name: "Koktejly",
  translatedName: { "cs-CZ": "Koktejly", "en-US": "Cocktails" },
});

const fixtureProducts = [
  menuProduct({
    id: "dragon-breath",
    _categoryId: "cocktails",
    name: "🐉 DRAČÍ DECH",
    translatedName: { "cs-CZ": "🐉 DRAČÍ DECH", "en-US": "🐉 DRAGON’S BREATH" },
    description: "Tropický sladko-kyselý drink s rumem a limetkou.",
    translatedDescription: {
      "cs-CZ": "Tropický sladko-kyselý drink s rumem a limetkou.",
      "en-US":
        "Playful at first glance, yet glowing beneath the surface with rum, grenadine, and fresh citrus.",
    },
    priceWithVat: "125",
  }),
  menuProduct({
    id: "long-item",
    _categoryId: "cocktails",
    name: "Klobása černá 200 g s křenem, hořčicí nebo kečupem",
    translatedName: {
      "cs-CZ": "Klobása černá 200 g s křenem, hořčicí nebo kečupem",
      "en-US": "Black sausage 200 g with ketchup, mustard or horseradish",
    },
    description: "Podáváno s chlebem.",
    translatedDescription: {
      "cs-CZ": "Podáváno s chlebem.",
      "en-US": "Served with bread, mustard, and freshly grated horseradish.",
    },
    priceWithVat: "125",
  }),
  menuProduct({
    id: "wine-bottle",
    _categoryId: "cocktails",
    name: "Láhev vína 0.7 l",
    translatedName: {
      "cs-CZ": "Láhev vína 0.7 l",
      "en-US": "Bottle of Wine 0.7 l",
    },
    priceWithVat: null,
  }),
];

let browser: Browser;
let compiledCss: string;

describe("MenuSection browser layout", () => {
  beforeAll(async () => {
    if (!chromiumAvailable) return;
    const globalsCss = readFileSync(
      path.join(appRoot, "app/globals.css"),
      "utf8"
    );
    const result = await postcss([
      tailwindcss({
        ...tailwindConfig,
        content: [
          path.join(appRoot, "features/menu/components/menu-client.tsx"),
          path.join(appRoot, "features/menu/components/menu-section.tsx"),
        ],
      }),
    ]).process(globalsCss, { from: path.join(appRoot, "app/globals.css") });
    compiledCss = result.css;
    browser = await chromium.launch({ channel: "chromium" });
  });

  afterAll(async () => {
    await browser?.close();
  });

  for (const locale of ["en-US", "cs-CZ"] as const satisfies Locale[]) {
    for (const [label, width, textZoom] of [
      ["360px at 100% text", 360, 1],
      ["390px at 100% text", 390, 1],
      ["360px at 200% text", 360, 2],
      ["390px at 200% text", 390, 2],
      ["1440px desktop at 100% text", 1440, 1],
    ] as const) {
      test.skipIf(!chromiumAvailable)(
        `keeps ${locale} item names readable without intersecting prices on ${label}`,
        async () => {
          const markup = renderOnLocaleRoute(
            <div className="max-w-4xl mx-auto px-4 sm:px-6 py-16">
              <MenuSection
                category={fixtureCategory}
                products={fixtureProducts}
                emoji="🍹"
              />
            </div>,
            locale
          );
          const zoomCss =
            textZoom === 2 ? "html { font-size: 200% !important; }" : "";
          const html = `<!doctype html>
<html lang="${locale}">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <style>${compiledCss}\n${zoomCss}</style>
</head>
<body class="bg-black text-white"><main>${markup}</main></body>
</html>`;

          const context = await browser.newContext({
            viewport: { width, height: 900 },
          });
          try {
            const page = await context.newPage();
            await page.setContent(html, { waitUntil: "load" });
            const metrics = await page.evaluate(() => {
              const intersects = (a: DOMRect, b: DOMRect) =>
                a.left < b.right - 0.5 &&
                a.right > b.left + 0.5 &&
                a.top < b.bottom - 0.5 &&
                a.bottom > b.top + 0.5;
              const textRects = (el: Element | null) => {
                if (!el) return [];
                const range = document.createRange();
                range.selectNodeContents(el);
                return [...range.getClientRects()].filter(
                  (r) => r.width > 0.5 && r.height > 0.5
                );
              };

              const rows = [...document.querySelectorAll("main h3")].map(
                (h3) => {
                  const textCol = h3.parentElement;
                  const priceEl = textCol?.nextElementSibling ?? null;
                  const descEl = textCol?.querySelector("p") ?? null;
                  const contentRects = [...textRects(h3), ...textRects(descEl)];
                  const priceRects = textRects(priceEl);
                  const overlapsPrice = contentRects.some((cr) =>
                    priceRects.some((pr) => intersects(cr, pr))
                  );
                  return {
                    name: h3.textContent?.trim() ?? "",
                    nameWidth: Math.round(h3.clientWidth),
                    overlapsPrice,
                  };
                }
              );

              return {
                scrollWidth: document.documentElement.scrollWidth,
                innerWidth: window.innerWidth,
                rows,
              };
            });

            expect(metrics.scrollWidth).toBeLessThanOrEqual(width);
            for (const row of metrics.rows) {
              expect(row.overlapsPrice).toBe(false);
              expect(row.nameWidth).toBeGreaterThanOrEqual(120);
            }
          } finally {
            await context.close();
          }
        }
      );
    }
  }
});
