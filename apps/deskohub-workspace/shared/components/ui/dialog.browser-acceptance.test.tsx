import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type Browser,
  chromium,
  expect as expectInBrowser,
  firefox,
  type Page,
  webkit,
} from "@playwright/test";
import {
  playwrightBrowserInstalled,
  playwrightChromiumAvailable,
} from "@/shared/testing/playwright-browser";
import { compileWorkspaceAppStyles } from "@/shared/testing/workspace-app-styles.test-utils";

const chromiumAvailable = await playwrightChromiumAvailable();
let browser: Browser | undefined;
let appStyles = "";
let harness = "";

beforeAll(async () => {
  if (!chromiumAvailable) return;
  const [bundle, styles] = await Promise.all([
    Bun.build({
      entrypoints: [join(import.meta.dir, "dialog.browser-harness.tsx")],
      target: "browser",
      define: { "process.env": JSON.stringify({ NODE_ENV: "production" }) },
    }),
    compileWorkspaceAppStyles(),
  ]);
  const [script] = bundle.outputs;
  if (!script) throw new Error("The dialog browser harness failed to build.");
  harness = await script.text();
  appStyles = styles;
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser?.close();
});

const withPage = async (
  check: (page: Page) => Promise<void>,
  pageBrowser = browser
) => {
  if (!pageBrowser)
    throw new Error("The dialog browser has not been launched.");
  const page = await pageBrowser.newPage({
    viewport: { width: 1896, height: 1212 },
  });
  try {
    await page.setContent('<!doctype html><div id="root"></div>');
    await page.addStyleTag({ content: appStyles });
    await page.addScriptTag({ content: harness, type: "module" });
    await check(page);
  } finally {
    await page.close();
  }
};

test
  .skipIf(!chromiumAvailable)
  .each(["dialog", "card", "compact", "wide", "sheet"])(
  "the %s and its backdrop stay out of sight when the exit animation finishes",
  async (surface) => {
    await withPage(async (page) => {
      const trigger = page.getByRole("button", { name: `Open ${surface}` });
      await trigger.click();
      const dialog = page.getByRole("dialog", {
        name: `Reservation ${surface}`,
      });
      const exits = await dialog.evaluate(async (panel) => {
        const backdrop = panel.previousElementSibling;
        if (!backdrop) throw new Error("The backdrop is missing.");
        const closeButton = panel.querySelector<HTMLElement>(":scope > button");
        if (!closeButton) throw new Error("The close button is missing.");

        const closed = new Promise<void>((resolve) => {
          const observer = new MutationObserver(() => {
            if (panel.getAttribute("data-state") === "closed") {
              observer.disconnect();
              resolve();
            }
          });
          observer.observe(panel, { attributeFilter: ["data-state"] });
        });
        closeButton.click();
        await closed;

        const inSight = (element: Element) =>
          Number(getComputedStyle(element).opacity) > 0 &&
          element.getBoundingClientRect().left < window.innerWidth;
        return [panel, backdrop].map((element) => {
          const [exit] = element.getAnimations();
          if (!exit?.effect) throw new Error("The exit animation is missing.");
          const { endTime } = exit.effect.getComputedTiming();
          // Sample the endpoint before Radix handles animationend and unmounts.
          exit.pause();
          exit.currentTime = endTime / 2;
          const midpoint = inSight(element);
          exit.currentTime = endTime;
          const end = inSight(element);
          exit.currentTime = endTime / 2;
          exit.play();
          return { midpoint, end };
        });
      });
      expect(exits).toEqual([
        { midpoint: true, end: false },
        { midpoint: true, end: false },
      ]);
      await expectInBrowser(dialog).toHaveCount(0);
      await expectInBrowser(trigger).toBeFocused();
    });
  }
);

const smallScreens = [
  { name: "a phone held sideways", width: 667, height: 375 },
  { name: "a very small phone", width: 320, height: 480 },
  { name: "200% text", width: 375, height: 667, rootFontSize: "200%" },
];

test
  .skipIf(!chromiumAvailable)
  .each([
    "dialog",
    "flush",
    "card",
    "compact",
    "wide",
    "left sheet",
    "right sheet",
    "top sheet",
    "bottom sheet",
  ])(
  "a tall %s keeps its close button and its last action within reach on small screens",
  async (surface) => {
    for (const { name, width, height, rootFontSize } of smallScreens) {
      await withPage(async (page) => {
        await page.setViewportSize({ width, height });
        await page.emulateMedia({ reducedMotion: "reduce" });
        if (rootFontSize)
          await page.addStyleTag({
            content: `html { font-size: ${rootFontSize} }`,
          });
        await page
          .getByRole("button", { name: `Open tall ${surface}`, exact: true })
          .click();
        const panel = page.getByRole("dialog", { name: `Tall ${surface}` });
        await panel.evaluate((node) =>
          Promise.all(node.getAnimations().map(({ finished }) => finished))
        );
        const close = panel.getByRole("button", { name: "Close", exact: true });
        const lastAction = panel.getByRole("button", { name: "Last action" });
        const pageScroll = await page.evaluate(() => window.scrollY);

        const expectWithinReach = async (control: typeof close) => {
          await expectInBrowser(control, name).toBeInViewport({ ratio: 1 });
          // Fails when something covers the control.
          await control.click({ timeout: 2000, trial: true });
        };
        await expectWithinReach(close);
        // The arrow keys and End scroll the panel even from the close button.
        await close.focus();
        await page.keyboard.press("End");
        await expectWithinReach(lastAction);
        await expectWithinReach(close);

        // Scrolling on past the panel's end leaves the page where it was.
        await lastAction.hover();
        await page.mouse.wheel(0, 2000);
        await page.evaluate(
          () => new Promise((resolve) => requestAnimationFrame(resolve))
        );
        expect(await page.evaluate(() => window.scrollY)).toBe(pageScroll);

        await close.click();
        await expectInBrowser(panel).toHaveCount(0);
      });
    }
  }
);

for (const engine of [chromium, firefox, webkit]) {
  // Every check needs Chromium's harness; CI has no other browser installed.
  const available =
    chromiumAvailable && (await playwrightBrowserInstalled(engine));

  test.skipIf(!available)(
    `focus stays in view in a tall pop-up in ${engine.name()}`,
    async () => {
      const engineBrowser = await engine.launch({ headless: true });
      try {
        for (const { name, width, height, rootFontSize } of smallScreens) {
          for (const surface of ["form", "form sheet"]) {
            await withPage(async (page) => {
              await page.setViewportSize({ width, height });
              await page.emulateMedia({ reducedMotion: "reduce" });
              if (rootFontSize)
                await page.addStyleTag({
                  content: `html { font-size: ${rootFontSize} }`,
                });
              await page
                .getByRole("button", {
                  name: `Open tall ${surface}`,
                  exact: true,
                })
                .click();
              const panel = page.getByRole("dialog", {
                name: `Tall ${surface}`,
              });
              const firstField = panel.getByLabel("First field");
              const lastAction = panel.getByRole("button", {
                name: "Last action",
              });
              const close = panel.getByRole("button", {
                name: "Close",
                exact: true,
              });
              await expectInBrowser(firstField).toBeFocused();

              // Forwards from the close button at the end of the content.
              await close.focus();
              await panel.evaluate((node) => {
                node.scrollTop = node.scrollHeight;
              });
              await expectInBrowser(firstField).not.toBeInViewport();
              await page.keyboard.press("Tab");
              await expectInBrowser(firstField).toBeFocused();
              await expectInBrowser(firstField, name).toBeInViewport({
                ratio: 1,
              });

              // Backwards from the first field, over the close button.
              await page.keyboard.press("Shift+Tab");
              await expectInBrowser(close).toBeFocused();
              await expectInBrowser(close).toBeInViewport({ ratio: 1 });
              // WebKit's plain Tab passes over buttons.
              if (engine === webkit) return;
              await page.keyboard.press("Shift+Tab");
              await expectInBrowser(lastAction).toBeFocused();
              await expectInBrowser(lastAction, name).toBeInViewport({
                ratio: 1,
              });
            }, engineBrowser);
          }
        }
      } finally {
        await engineBrowser.close();
      }
    }
  );

  test.skipIf(!available)(
    `a pop-up whose first control is out of view opens at its title in ${engine.name()}`,
    async () => {
      const engineBrowser = await engine.launch({ headless: true });
      try {
        await withPage(async (page) => {
          await page.setViewportSize({ width: 667, height: 375 });
          await page.emulateMedia({ reducedMotion: "reduce" });
          await page
            .getByRole("button", { name: "Open tall dialog", exact: true })
            .click();
          const panel = page.getByRole("dialog", { name: "Tall dialog" });
          await expectInBrowser(panel).toBeFocused();
          await expectInBrowser(
            panel.getByRole("heading", { name: "Tall dialog" })
          ).toBeInViewport({ ratio: 1 });
          await page.keyboard.press("End");
          await expectInBrowser(
            panel.getByRole("button", { name: "Last action" })
          ).toBeInViewport({ ratio: 1 });
        }, engineBrowser);
      } finally {
        await engineBrowser.close();
      }
    }
  );

  test.skipIf(!available)(
    `a pop-up that opens on itself lets the first Shift+Tab reach its close button in ${engine.name()}`,
    async () => {
      const engineBrowser = await engine.launch({ headless: true });
      try {
        await withPage(async (page) => {
          await page.setViewportSize({ width: 667, height: 375 });
          await page.emulateMedia({ reducedMotion: "reduce" });
          await page
            .getByRole("button", { name: "Open tall dialog", exact: true })
            .click();
          const panel = page.getByRole("dialog", { name: "Tall dialog" });
          await expectInBrowser(panel).toBeFocused();
          await page.keyboard.press("Shift+Tab");
          await expectInBrowser(
            panel.getByRole("button", { name: "Close", exact: true })
          ).toBeFocused();
        }, engineBrowser);
      } finally {
        await engineBrowser.close();
      }
    }
  );

  test.skipIf(!available)(
    `Shift+Tab leaves a field clear of the close button in ${engine.name()}`,
    async () => {
      const engineBrowser = await engine.launch({ headless: true });
      try {
        await withPage(async (page) => {
          await page.setViewportSize({ width: 667, height: 375 });
          await page
            .getByRole("button", { name: "Open tall form", exact: true })
            .click();
          const panel = page.getByRole("dialog", { name: "Tall form" });
          const field = panel.getByLabel("First field");
          const close = panel.getByRole("button", {
            name: "Close",
            exact: true,
          });
          await panel.evaluate((node) =>
            Promise.all(node.getAnimations().map(({ finished }) => finished))
          );
          await panel
            .getByLabel("Second field")
            .evaluate((node) => node.focus({ preventScroll: true }));

          // The field sits level with the close button.
          await field.evaluate((node) => {
            const scroller = node.closest('[role="dialog"]');
            if (!scroller) throw new Error("The panel is missing.");
            scroller.scrollTop +=
              node.getBoundingClientRect().top -
              scroller.getBoundingClientRect().top -
              20;
          });
          await page.waitForTimeout(300);
          await page.keyboard.press("Shift+Tab");
          await expectInBrowser(field).toBeFocused();
          // WebKit scrolls to a focused field again a moment later.
          await page.waitForTimeout(500);
          const [fieldBox, closeBox] = await Promise.all([
            field.boundingBox(),
            close.boundingBox(),
          ]);
          if (!fieldBox || !closeBox)
            throw new Error("The field or the close button is not visible.");
          expect(fieldBox.y).toBeGreaterThanOrEqual(
            closeBox.y + closeBox.height
          );
        }, engineBrowser);
      } finally {
        await engineBrowser.close();
      }
    }
  );

  test.skipIf(!available)(
    `a click straight after Tab reaches its button in a scrolled pop-up in ${engine.name()}`,
    async () => {
      const engineBrowser = await engine.launch({ headless: true });
      try {
        await withPage(async (page) => {
          await page.setViewportSize({ width: 667, height: 375 });
          await page
            .getByRole("button", { name: "Open long list", exact: true })
            .click();
          const panel = page.getByRole("dialog", { name: "Long list" });
          await panel.evaluate((node) =>
            Promise.all(node.getAnimations().map(({ finished }) => finished))
          );
          const button = panel.getByRole("button", { name: "Pick four" });
          await button.evaluate((node) => {
            node.addEventListener("click", () => {
              node.dataset.clicked = "true";
            });
          });
          const scrollTop = () => panel.evaluate((node) => node.scrollTop);

          // Tab alone scrolls the panel. The focus ends on a link, because
          // WebKit keeps a focused text field in place anyway.
          const link = panel.getByRole("link", { name: "Row five" });
          for (let press = 0; press < 12; press += 1) {
            if (await link.evaluate((node) => node === document.activeElement))
              break;
            await page.keyboard.press("Tab");
          }
          await expectInBrowser(link).toBeFocused();
          await page.waitForTimeout(500);
          const before = await scrollTop();
          expect(before).toBeGreaterThan(0);

          await expectInBrowser(button).toBeInViewport({ ratio: 1 });
          const target = await button.boundingBox();
          if (!target) throw new Error("The button is not visible.");
          await page.mouse.move(
            target.x + target.width / 2,
            target.y + target.height / 2
          );
          await page.mouse.down();
          await page.waitForTimeout(100);
          expect(await scrollTop()).toBe(before);
          await page.mouse.up();
          await expectInBrowser(button).toHaveAttribute("data-clicked", "true");
        }, engineBrowser);
      } finally {
        await engineBrowser.close();
      }
    }
  );

  test.skipIf(!available)(
    `a pop-up stays still when a press or a script moves focus in ${engine.name()}`,
    async () => {
      const engineBrowser = await engine.launch({ headless: true });
      try {
        await withPage(async (page) => {
          await page.setViewportSize({ width: 667, height: 375 });
          await page.emulateMedia({ reducedMotion: "reduce" });
          await page
            .getByRole("button", { name: "Open tall form", exact: true })
            .click();
          const panel = page.getByRole("dialog", { name: "Tall form" });
          const field = panel.getByLabel("First field");
          const close = panel.getByRole("button", {
            name: "Close",
            exact: true,
          });
          const scrollTop = () => panel.evaluate((node) => node.scrollTop);
          await field.fill("Winter sale offer 2027");
          // Tab presses that are over must not count for the focus below.
          await page.keyboard.press("Shift+Tab");
          await expectInBrowser(close).toBeFocused();
          await page.keyboard.press("Tab");
          await expectInBrowser(field).toBeFocused();
          // Clears the selection Tab makes, which a press would try to drag.
          await page.keyboard.press("End");
          await page.keyboard.press("Shift+Tab");
          await expectInBrowser(close).toBeFocused();

          // The field sits close under the panel's top edge.
          await field.evaluate((node) => {
            const scroller = node.closest('[role="dialog"]');
            if (!scroller) throw new Error("The panel is missing.");
            scroller.scrollTop +=
              node.getBoundingClientRect().top -
              scroller.getBoundingClientRect().top -
              20;
          });
          const before = await scrollTop();
          expect(before).toBeGreaterThan(0);

          const box = await field.boundingBox();
          if (!box) throw new Error("The field is not visible.");
          const x = box.x + 60;
          const y = box.y + box.height / 2;
          await page.mouse.move(x, y);
          await page.mouse.down();
          await expectInBrowser(field).toBeFocused();
          await page.mouse.move(x + 1, y);
          await page.mouse.up();
          expect(await scrollTop()).toBe(before);
          // The cursor stays where the press was, inside the text.
          await page.keyboard.type("X");
          expect((await field.inputValue()).indexOf("X")).toBeGreaterThan(0);

          await close.focus();
          await panel.evaluate((node) => {
            node.scrollTop = node.scrollHeight;
          });
          const end = await scrollTop();
          await field.evaluate((node) => node.focus({ preventScroll: true }));
          await expectInBrowser(field).toBeFocused();
          expect(await scrollTop()).toBe(end);
        }, engineBrowser);
      } finally {
        await engineBrowser.close();
      }
    }
  );
}

test.skipIf(!chromiumAvailable)(
  "dialog actions grow with labels that wrap",
  async () => {
    await withPage(async (page) => {
      const open = page.getByRole("button", { name: "Open long labels" });
      const actions = page
        .getByRole("dialog")
        .getByRole("button", { name: /entry pack|invoice/ });
      await page.emulateMedia({ reducedMotion: "reduce" });
      await open.click();
      // A label on one line keeps the button's usual height.
      await expectInBrowser(actions).toHaveCount(2);
      await expectInBrowser(actions.first()).toHaveCSS("height", "44px");
      await expectInBrowser(actions.last()).toHaveCSS("height", "44px");
      await page.keyboard.press("Escape");

      await page.setViewportSize({ width: 320, height: 667 });
      await page.addStyleTag({ content: "html { font-size: 200% }" });
      await open.click();
      const spill = await actions.evaluateAll((buttons) =>
        buttons.map((button) => {
          const label = document.createRange();
          label.selectNodeContents(button);
          return (
            label.getBoundingClientRect().height -
            button.getBoundingClientRect().height
          );
        })
      );
      expect(spill).toHaveLength(2);
      for (const pixels of spill) expect(pixels).toBeLessThanOrEqual(0);
    });
  }
);

test.skipIf(!chromiumAvailable)(
  "dialog and sheet close controls are muted round icons",
  async () => {
    await withPage(async (page) => {
      const muted = await page.evaluate(() => {
        const reference = document.createElement("span");
        reference.style.color =
          "color-mix(in oklab, var(--brand-navy-blue) 60%, transparent)";
        document.body.append(reference);
        const color = getComputedStyle(reference).color;
        reference.remove();
        return color;
      });
      for (const surface of ["dialog", "sheet"]) {
        await page.getByRole("button", { name: `Open ${surface}` }).click();
        const panel = page.getByRole("dialog", {
          name: `Reservation ${surface}`,
        });
        const close = panel.getByRole("button", { name: "Close", exact: true });
        const style = await close.evaluate((node) => {
          const computed = getComputedStyle(node);
          return {
            background: computed.backgroundColor,
            color: computed.color,
            height: computed.height,
            radius: Number.parseFloat(computed.borderTopLeftRadius),
            shadow: computed.boxShadow,
            width: computed.width,
          };
        });
        expect(style).toMatchObject({
          background: "rgba(0, 0, 0, 0)",
          color: muted,
          height: "32px",
          shadow: "none",
          width: "32px",
        });
        expect(style.radius).toBeGreaterThanOrEqual(16);
        await page.keyboard.press("Escape");
        await expectInBrowser(panel).toHaveCount(0);
      }
    });
  }
);

test.skipIf(!chromiumAvailable)(
  "a busy composed trigger keeps its size and a busy summary stays closed",
  async () => {
    await withPage(async (page) => {
      const idle = page.locator("[data-test-id=idle-trigger]");
      const loading = page.locator("[data-test-id=loading-trigger]");
      await expectInBrowser(loading).toBeDisabled();
      await expectInBrowser(loading).toHaveAttribute("aria-haspopup", "dialog");
      const idleBox = await idle.boundingBox();
      const loadingBox = await loading.boundingBox();
      expect(idleBox).not.toBeNull();
      expect(loadingBox).not.toBeNull();
      expect(loadingBox?.width).toBe(idleBox?.width);
      expect(loadingBox?.height).toBe(idleBox?.height);

      const enabledAppearance = await idle.evaluate((button) => {
        const { backgroundColor, backgroundImage, boxShadow, color } =
          getComputedStyle(button);
        return { backgroundColor, backgroundImage, boxShadow, color };
      });
      const busyAppearance = await loading.evaluate((button) => {
        const { backgroundColor, backgroundImage, boxShadow, color } =
          getComputedStyle(button);
        return { backgroundColor, backgroundImage, boxShadow, color };
      });
      expect(busyAppearance).toEqual(enabledAppearance);
      await expectInBrowser(loading).toHaveCSS("opacity", "1");
      await expectInBrowser(loading).toHaveCSS("pointer-events", "none");
      await expectInBrowser(loading).toHaveCSS(
        "-webkit-text-fill-color",
        "rgba(0, 0, 0, 0)"
      );
      await expectInBrowser(loading.locator("span")).toHaveCSS("opacity", "0");

      const die = loading.locator("svg[data-button-loading-die]");
      await expectInBrowser(die).toBeVisible();
      const dieBox = await die.boundingBox();
      if (!(dieBox && loadingBox)) throw new Error("Missing loading indicator");
      expect(dieBox.height).toBeCloseTo(loadingBox.height * 0.7, 1);
      expect(dieBox.x + dieBox.width / 2).toBeCloseTo(
        loadingBox.x + loadingBox.width / 2,
        1
      );
      expect(dieBox.y + dieBox.height / 2).toBeCloseTo(
        loadingBox.y + loadingBox.height / 2,
        1
      );

      await page
        .locator("details > summary[data-button-loading]")
        .first()
        .click({ force: true });
      await expectInBrowser(
        page.locator("details").first()
      ).not.toHaveAttribute("open");
    });
  }
);

test.skipIf(!chromiumAvailable)(
  "a focused trigger that becomes busy allows Tab and Shift+Tab",
  async () => {
    await withPage(async (page) => {
      const fixture = page.locator("[data-test-id=loading-focus]");
      const summary = fixture.locator("summary");
      await summary.focus();
      await expectInBrowser(summary).toHaveAttribute("aria-busy", "true");
      await expectInBrowser(summary).toBeFocused();
      await page.keyboard.press("Tab");
      await expectInBrowser(
        fixture.locator("[data-test-id=after-trigger]")
      ).toBeFocused();
      await summary.focus();
      await page.keyboard.press("Shift+Tab");
      await expectInBrowser(
        fixture.locator("[data-test-id=before-trigger]")
      ).toBeFocused();
    });
  }
);

test.skipIf(!chromiumAvailable)(
  "the die stays centered on the field button at the compact breakpoint",
  async () => {
    await withPage(async (page) => {
      const control = page.getByRole("button", { name: "Calendar" });
      await expectInBrowser(control).toHaveCSS("width", "176px");
      const geometry = await control.evaluate((button) => {
        const die = button.querySelector("[data-button-loading-die]");
        if (!die) throw new Error("Missing loading indicator");
        return {
          position: getComputedStyle(button).position,
          centerY: Number.parseFloat(getComputedStyle(die).top),
          height: button.clientHeight,
        };
      });
      expect(geometry.position).toBe("relative");
      expect(geometry.centerY).toBe(geometry.height / 2);
    });
  }
);

test.skipIf(!chromiumAvailable)(
  "slotted inputs keep their width and center the die when loading",
  async () => {
    for (const width of [375, 1280]) {
      await withPage(async (page) => {
        await page.setViewportSize({ width, height: 900 });
        const inputs = page.locator('input[type="button"]');
        await expectInBrowser(inputs).toHaveCount(2);
        const idle = await inputs.evaluateAll((elements) =>
          elements.map((element) => element.getBoundingClientRect().width)
        );
        expect(idle[0]).toBe(400);
        if (width === 375) {
          expect(idle[1]).toBe(400);
        } else {
          expect(idle[1]).toBeLessThan(400);
        }
        await page
          .getByRole("button", { name: "Toggle slotted controls" })
          .click();
        const dies = page.locator("[data-button-loading-input] svg");
        const expectCenteredDies = async () => {
          for (const [index, idleWidth] of idle.entries()) {
            await expectInBrowser(inputs.nth(index)).toBeDisabled();
            await expectInBrowser(dies.nth(index)).toBeVisible();
            await expectInBrowser
              .poll(async () => {
                const control = await inputs.nth(index).boundingBox();
                const die = await dies.nth(index).boundingBox();
                if (!(control && die))
                  throw new Error("Missing input or loading die");
                expect(control.width).toBeCloseTo(idleWidth, 1);
                expect(die.width).toBeCloseTo(22, 1);
                expect(die.height).toBeCloseTo(22, 1);
                return Math.hypot(
                  die.x + die.width / 2 - control.x - control.width / 2,
                  die.y + die.height / 2 - control.y - control.height / 2
                );
              })
              .toBeLessThan(1);
          }
        };
        await expectCenteredDies();
        const firstInput = await inputs.first().boundingBox();
        await page.locator("section details > summary").click();
        const movedInput = await inputs.first().boundingBox();
        expect(movedInput?.y).toBeGreaterThan(firstInput?.y ?? 0);
        await expectCenteredDies();
      });
    }
  }
);

test.skipIf(!chromiumAvailable)(
  "focused slotted links stay mounted and block activation while loading",
  async () => {
    for (const id of ["loading-anchor", "loading-router-link"]) {
      await withPage(async (page) => {
        const link = page.locator(`[data-test-id=${id}]`);
        const toggle = page.getByRole("button", {
          name: "Toggle slotted controls",
        });
        await link.focus();
        const original = await link.elementHandle();
        if (!original) throw new Error("Missing slotted link");
        // Resolve loading without moving focus to the fixture toggle.
        await toggle.evaluate((button) => button.click());
        await expectInBrowser(link).toHaveAttribute("aria-disabled", "true");
        await expectInBrowser(link).toHaveAttribute("aria-busy", "true");
        await expectInBrowser(link).toBeFocused();
        await page.keyboard.press("Enter");
        for (const event of [
          newEvent("click"),
          newEvent("click", { ctrlKey: true }),
          newEvent("auxclick", { button: 1 }),
        ]) {
          expect(
            await link.evaluate(
              (anchor, { type, init }) =>
                anchor.dispatchEvent(new MouseEvent(type, init)),
              event
            )
          ).toBe(false);
        }
        expect(page.url()).toBe("about:blank");
        await toggle.evaluate((button) => button.click());
        await expectInBrowser(link).not.toHaveAttribute("aria-busy");
        await expectInBrowser(link).toBeFocused();
        expect(
          await original.evaluate((anchor) => anchor === document.activeElement)
        ).toBe(true);
      });
    }
  }
);

function newEvent(type: string, init?: MouseEventInit) {
  return { type, init: { bubbles: true, cancelable: true, ...init } };
}

test.skipIf(!chromiumAvailable)(
  "a loading die stays still with reduced motion and animates when allowed",
  async () => {
    await withPage(async (page) => {
      const die = page.locator(
        "[data-test-id=loading-trigger] [data-button-loading-die]"
      );
      await page.emulateMedia({ reducedMotion: "reduce" });
      await expectInBrowser(die.locator(":scope > path")).toBeVisible();

      await page.emulateMedia({ reducedMotion: "no-preference" });
      const face = die.locator("g path").first();
      await expectInBrowser(face).toBeVisible();
      const firstFrame = await face.getAttribute("d");
      await expectInBrowser(face).not.toHaveAttribute("d", firstFrame ?? "");
    });
  }
);
