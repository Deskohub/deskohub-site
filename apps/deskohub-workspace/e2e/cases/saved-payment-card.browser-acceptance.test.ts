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
      await page.setContent(billing);
      await expectSavedCardBilling(page, false, 250);
      expect(
        await outcomeOf(expectSavedCardBilling(page, true, 250))
      ).toThrow();
      await page.setContent(
        `${billing}<h3>${m.accountBillingPaymentMethodsTitle({}, { locale: "en-US" })}</h3><div data-slot="saved-cards-empty">Empty</div>`
      );
      await expectSavedCardBilling(page, true, 1000);
      expect(
        await outcomeOf(expectSavedCardBilling(page, false, 250))
      ).toThrow();
    } finally {
      await browser.close();
    }
  },
  15000
);
