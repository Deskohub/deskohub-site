import { expect, test } from "bun:test";
import { chromium } from "@playwright/test";
import { m } from "@/features/i18n";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { outcomeOf } from "@/shared/testing/promise-outcome.test-utils";
import { expectSavedCardBilling } from "./saved-payment-card";

test.skipIf(!(await playwrightChromiumAvailable()))(
  "a missing Billing control cannot turn an enabled saved-card journey into a disabled pass",
  async () => {
    const browser = await chromium.launch({ headless: true });
    try {
      const page = await browser.newPage();
      const billing = "<h3>Billing details</h3>";
      const preview = (value: string) =>
        `<meta name="workspace-saved-payment-methods" content="${value}">${billing}`;
      await page.setContent(billing);
      expect(await outcomeOf(expectSavedCardBilling(page, 250))).toThrow();
      await page.setContent(preview("off"));
      expect(await expectSavedCardBilling(page, 250)).toBe(false);
      await page.setContent(preview("on"));
      expect(await outcomeOf(expectSavedCardBilling(page, 250))).toThrow();
      await page.setContent(
        `${preview("on")}<h3>${m.accountBillingPaymentMethodsTitle({}, { locale: "en-US" })}</h3><div data-slot="saved-cards-empty">Empty</div>`
      );
      expect(await expectSavedCardBilling(page, 1000)).toBe(true);
    } finally {
      await browser.close();
    }
  },
  15000
);
