import { expect as expectPage } from "@playwright/test";
import { m } from "@/features/i18n";
import { describeBrowserComponentFixture } from "@/shared/testing/browser-component-fixture.test-utils";

describeBrowserComponentFixture(
  "Future feature tooltip",
  new URL("./future-feature-tooltip.test-fixture.tsx", import.meta.url),
  (fixtureTest) => {
    fixtureTest(
      "keyboard can read a localized hint for a disabled action",
      async (page) => {
        const wrapper = page.getByRole("group", { name: "Unavailable action" });
        const child = wrapper.getByRole("button", {
          name: "Unavailable action",
        });
        const hint = page.getByRole("tooltip");
        await expectPage(child).toBeDisabled();
        await page.getByRole("button", { name: "Before" }).focus();
        await page.keyboard.press("Tab");
        await expectPage(wrapper).toBeFocused();
        await expectPage(hint).toHaveText(
          m.account_future_feature_tooltip({}, { locale: "cs-CZ" })
        );
        await expectPage(wrapper).toHaveAccessibleDescription(
          await hint.innerText()
        );
        await page.keyboard.press("Escape");
        await expectPage(hint).toBeHidden();
        await expectPage(wrapper).toBeFocused();
      }
    );
  }
);
