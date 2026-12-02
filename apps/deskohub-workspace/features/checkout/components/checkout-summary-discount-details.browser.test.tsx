import { expect as expectPage } from "@playwright/test";
import { m } from "@/features/i18n";
import { describeBrowserComponentFixture } from "@/shared/testing/browser-component-fixture.test-utils";

describeBrowserComponentFixture(
  "Checkout summary discount details",
  new URL(
    "./checkout-summary-discount-details.test-fixture.tsx",
    import.meta.url
  ),
  (fixtureTest) => {
    fixtureTest(
      "tab focuses the checkout discount button and shows the offer",
      async (page) => {
        const hint = page.getByRole("tooltip");
        await expectPage(hint).toBeHidden();
        await page.getByRole("button", { name: "Before" }).focus();
        await page.keyboard.press("Tab");
        const discount = page.getByRole("button", {
          name: m.checkoutSummaryDiscountDetailsTrigger(
            { product: "Reserved Desk" },
            { locale: "en-US" }
          ),
        });
        await expectPage(discount).toBeFocused();
        await expectPage(hint.getByText("Summer sale")).toBeVisible();
        await page.keyboard.press("Escape");
        await expectPage(hint).toBeHidden();
        await expectPage(discount).toBeFocused();
      }
    );
  }
);
