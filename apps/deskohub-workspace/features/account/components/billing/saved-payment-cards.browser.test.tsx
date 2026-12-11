import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import { type Browser, chromium } from "@playwright/test";
import { renderToReadableStream } from "react-dom/server";
import type { SavedCardView } from "@/features/account/contracts";
import { type Locale, m } from "@/features/i18n";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { compileWorkspaceAppStyles } from "@/shared/testing/workspace-app-styles.test-utils";

mock.module("@/features/account/saved-card-actions", () => ({
  startSavedCardEnrollment: mock(() => Promise.resolve({})),
  removeSavedCard: mock(() => Promise.resolve({})),
}));

const { BillingScreen } = await import("./billing-screen");
const { SavedPaymentCards } = await import("./saved-payment-cards");

const chromiumAvailable = await playwrightChromiumAvailable();
const phoneWidths = [320, 375] as const;
const locales = ["en-US", "cs-CZ"] as const satisfies readonly Locale[];
let browser: Browser | undefined;
let styles = "";

/** The longest scheme names, so the labels wrap the most. */
const cards: readonly SavedCardView[] = [
  { contractId: "dhcardcontract0001", circuit: "AMEX", suffix: "0005" },
  { contractId: "dhcardcontract0002", circuit: "BANCOMAT_PAY", suffix: "4242" },
  { contractId: "dhcardcontract0003" },
];

/** The billing section as the account frame lays it out on a phone. */
const billingDocument = async (locale: Locale) => {
  const stream = await renderToReadableStream(
    <BillingScreen
      locale={locale}
      paymentMethods={
        <SavedPaymentCards
          cards={Promise.resolve({ kind: "loaded", cards })}
          locale={locale}
        />
      }
    >
      {null}
    </BillingScreen>
  );
  await stream.allReady;
  const markup = await new Response(stream).text();
  return `<!doctype html><html><head><meta name="viewport" content="width=device-width, initial-scale=1"><style>${styles}</style></head><body><main class="px-4 pt-8"><div class="@container min-w-0">${markup}</div></main></body></html>`;
};

beforeAll(async () => {
  if (!chromiumAvailable) return;
  styles = await compileWorkspaceAppStyles();
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser?.close();
});

describe.each(locales)("saved card rows on a phone in %s", (locale) => {
  test.skipIf(!chromiumAvailable).each(phoneWidths)(
    "keep each card label beside its Remove button at %ipx",
    async (width) => {
      if (!browser) throw new Error("Chromium did not start");
      const page = await browser.newPage({
        viewport: { width, height: 900 },
      });
      await page.setContent(await billingDocument(locale));

      const removeButtons = page.getByRole("button", {
        name: m.accountSavedCardRemoveConfirmAction({}, { locale }),
      });
      expect(await removeButtons.count()).toBe(cards.length);

      for (const remove of await removeButtons.all()) {
        const labelId = await remove.getAttribute("aria-describedby");
        const row = remove.locator("xpath=ancestor::li[1]");
        const [rowBox, labelBox, buttonBox] = await Promise.all([
          row.boundingBox(),
          page.locator(`[id="${labelId}"]`).boundingBox(),
          remove.boundingBox(),
        ]);
        if (!rowBox || !labelBox || !buttonBox) {
          throw new Error("A saved card row isn't rendered");
        }

        expect(labelBox.x + labelBox.width).toBeLessThanOrEqual(buttonBox.x);
        expect(buttonBox.x + buttonBox.width).toBeLessThanOrEqual(
          rowBox.x + rowBox.width
        );
        expect(labelBox.width).toBeGreaterThan(rowBox.width / 2);
        expect(buttonBox.width).toBeLessThan(labelBox.width);

        const badge = row.locator('> span[aria-hidden="true"]');
        const badgeMetrics = await badge.evaluate((el) => ({
          clientWidth: el.clientWidth,
          scrollWidth: el.scrollWidth,
          fontSize: getComputedStyle(el.firstElementChild ?? el).fontSize,
          hasText: (el.textContent?.trim().length ?? 0) > 0,
        }));
        expect(badgeMetrics.scrollWidth).toBeLessThanOrEqual(
          badgeMetrics.clientWidth
        );
        if (badgeMetrics.hasText) {
          expect(badgeMetrics.fontSize).toBe("10px");
        }
      }
      await page.close();
    }
  );
});
