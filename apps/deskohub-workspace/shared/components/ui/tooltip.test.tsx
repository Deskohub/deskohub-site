import { expect as expectPage } from "@playwright/test";
import { describeBrowserComponentFixture } from "@/shared/testing/browser-component-fixture.test-utils";

describeBrowserComponentFixture(
  "Workspace tooltips",
  new URL("./tooltip.test-fixture.tsx", import.meta.url),
  (fixtureTest) => {
    fixtureTest(
      "touch toggles the hint and still runs a composed control",
      async (page) => {
        const toggle = page.getByRole("button", { name: "Format" });
        const hint = page.getByRole("tooltip");
        await toggle.tap();
        await expectPage(toggle).toHaveAttribute("aria-pressed", "true");
        await expectPage(hint).toHaveText("Formatting hint");
        await toggle.tap();
        await expectPage(toggle).toHaveAttribute("aria-pressed", "false");
        await expectPage(hint).toBeHidden();
        await toggle.tap();
        await expectPage(hint).toBeVisible();
        await page.getByTestId("outside").tap({ position: { x: 10, y: 10 } });
        await expectPage(hint).toBeHidden();
      },
      true
    );

    fixtureTest(
      "a touch tap still submits a form from a tooltip trigger",
      async (page) => {
        await page.getByRole("button", { name: "Submit action" }).tap();
        await expectPage(page.getByLabel("Submissions")).toHaveText("1");
        await expectPage(page.getByRole("tooltip")).toHaveText("Submit hint");
      },
      true
    );

    fixtureTest(
      "touch and keyboard can open editor popovers and menus through their hints",
      async (page) => {
        const popoverTrigger = page.getByRole("button", { name: "Edit link" });
        await popoverTrigger.tap();
        await expectPage(
          page.getByRole("textbox", { name: "Link address" })
        ).toBeFocused();
        await page.keyboard.press("Escape");
        await expectPage(popoverTrigger).toBeFocused();

        const menuTrigger = page.getByRole("button", { name: "Insert value" });
        await menuTrigger.focus();
        await page.keyboard.press("ArrowDown");
        const menuItem = page.getByRole("menuitem", { name: "Customer name" });
        await expectPage(menuItem).toBeFocused();
        await page.keyboard.press("Enter");
        await expectPage(menuItem).toBeHidden();
        await expectPage(menuTrigger).toBeFocused();
      },
      true
    );

    fixtureTest(
      "mouse hover works after a touchscreen tap on the same control",
      async (page) => {
        const trigger = page.getByRole("button", { name: "Format" });
        const hint = page.getByRole("tooltip");
        await trigger.tap();
        await expectPage(hint).toBeVisible();
        await page.getByTestId("outside").tap({ position: { x: 10, y: 10 } });
        await expectPage(hint).toBeHidden();
        await trigger.hover();
        await expectPage(hint).toBeVisible();
      },
      true
    );
  }
);
