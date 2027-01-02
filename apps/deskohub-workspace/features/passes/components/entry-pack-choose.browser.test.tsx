import { expect, mock, test } from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { chromium } from "@playwright/test";
import { renderToStaticMarkup } from "react-dom/server";
import { CheckoutFlowLayout } from "@/features/checkout/components/checkout-flow-layout";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { compileWorkspaceAppStyles } from "@/shared/testing/workspace-app-styles.test-utils";

mock.module("next/image", () => ({ default: () => null }));
const { EntryPackChoose } = await import("./entry-pack-choose");

test.skipIf(!(await playwrightChromiumAvailable())).each(supportedLocales)(
  "the pack footer leaves focused seats visible and scrolls away at high zoom in %s",
  async (locale) => {
    const css = await compileWorkspaceAppStyles();
    const html = renderToStaticMarkup(
      <CheckoutFlowLayout activeStepKey="chooseSpace" locale={locale}>
        <EntryPackChoose
          locale={locale}
          product={{ kind: "entry-pack", tier: "open-space", size: 5 }}
          validity={{ 5: "2027-02-15" }}
          onChange={() => {}}
          onContinue={() => {}}
        />
      </CheckoutFlowLayout>
    );
    const browser = await chromium.launch();
    try {
      const page = await browser.newPage();
      await page.setContent(`<!doctype html><style>${css}
        :root { --site-header-height: 96px; scroll-behavior: auto }
        header { position: fixed; inset: 0 0 auto; height: var(--site-header-height); z-index: 20 }
      </style><header></header>${html}`);
      const footer = page.locator("form footer");
      for (const [width, height] of [
        [360, 640],
        [390, 844],
        [1280, 720],
        [320, 256],
      ] as const) {
        await page.setViewportSize({ width, height });
        await page.evaluate(() => window.scrollTo(0, 0));
        expect(
          await footer.evaluate((node) => getComputedStyle(node).position)
        ).toBe(height === 256 ? "static" : "sticky");
        await page.locator('input[name="entry-pack-tier"]').first().focus();
        for (const key of ["ArrowDown", "ArrowDown", "ArrowUp", "ArrowUp"]) {
          await page.keyboard.press(key);
          const card = await page
            .locator("label:has(input:focus)")
            .boundingBox();
          const bar = await footer.boundingBox();
          if (!card || !bar) throw new Error("Missing seat or footer");
          expect(card.y).toBeGreaterThanOrEqual(95);
          expect(card.y + card.height).toBeLessThanOrEqual(bar.y + 1);
          expect(card.y + card.height).toBeLessThanOrEqual(height + 1);
          if (height !== 256)
            expect(bar.y + bar.height).toBeLessThanOrEqual(height + 1);
        }
      }
    } finally {
      await browser.close();
    }
  }
);
