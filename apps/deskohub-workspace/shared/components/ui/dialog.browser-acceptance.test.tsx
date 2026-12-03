import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type Browser,
  chromium,
  expect as expectInBrowser,
  type Page,
} from "@playwright/test";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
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

const withPage = async (check: (page: Page) => Promise<void>) => {
  if (!browser) throw new Error("The dialog browser has not been launched.");
  const page = await browser.newPage({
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

test.skipIf(!chromiumAvailable)(
  "the dialog and backdrop stay transparent when the exit animation finishes",
  async () => {
    await withPage(async (page) => {
      const trigger = page.getByRole("button", { name: "Open dialog" });
      await trigger.click();
      const dialog = page.getByRole("dialog", { name: "Reservation dialog" });
      const exitOpacity = await dialog.evaluate(async (panel) => {
        const backdrop = panel.previousElementSibling;
        if (!backdrop) throw new Error("The dialog backdrop is missing.");
        const closeButton = panel.querySelector("button");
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

        return [panel, backdrop].map((element) => {
          const [exit] = element.getAnimations();
          if (!exit?.effect) throw new Error("The exit animation is missing.");
          const { endTime } = exit.effect.getComputedTiming();
          // Sample the endpoint before Radix handles animationend and unmounts.
          exit.pause();
          exit.currentTime = endTime / 2;
          const midpoint = Number(getComputedStyle(element).opacity);
          exit.currentTime = endTime;
          const end = Number(getComputedStyle(element).opacity);
          exit.currentTime = endTime / 2;
          exit.play();
          return { midpoint, end };
        });
      });
      for (const { midpoint, end } of exitOpacity) {
        expect(midpoint).toBeGreaterThan(0);
        expect(midpoint).toBeLessThan(1);
        expect(end).toBe(0);
      }
      await expectInBrowser(dialog).toHaveCount(0);
      await expectInBrowser(trigger).toBeFocused();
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

      const visualState = await loading.evaluate((button) => {
        const spinner = getComputedStyle(button, "::after");
        return {
          textColor: getComputedStyle(button).webkitTextFillColor,
          spinner: spinner.maskImage,
          top: Number.parseFloat(spinner.top),
          left: Number.parseFloat(spinner.left),
          translate: spinner.translate,
        };
      });
      expect(visualState.textColor).toBe("rgba(0, 0, 0, 0)");
      expect(visualState.spinner).not.toBe("none");
      await expectInBrowser(loading.locator("span")).toHaveCSS("opacity", "0");
      expect(visualState.top).toBeCloseTo((loadingBox?.height ?? 0) / 2, 1);
      expect(visualState.left).toBeCloseTo((loadingBox?.width ?? 0) / 2, 1);
      expect(visualState.translate).toBe("-50% -50%");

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
  "the spinner stays centered on the field button at the compact breakpoint",
  async () => {
    await withPage(async (page) => {
      const control = page.getByRole("button", { name: "Calendar" });
      await expectInBrowser(control).toHaveCSS("width", "176px");
      const geometry = await control.evaluate((button) => {
        const spinner = getComputedStyle(button, "::after");
        return {
          position: getComputedStyle(button).position,
          centerY: Number.parseFloat(spinner.top),
          height: button.clientHeight,
        };
      });
      expect(geometry.position).toBe("relative");
      expect(geometry.centerY).toBe(geometry.height / 2);
    });
  }
);
