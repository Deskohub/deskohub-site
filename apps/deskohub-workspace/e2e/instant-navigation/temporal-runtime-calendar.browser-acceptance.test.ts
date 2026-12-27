import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { buildTemporalPolyfill } from "@/shared/polyfills/build-temporal-polyfill";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { compileWorkspaceAppStyles } from "@/shared/testing/workspace-app-styles.test-utils";
import { pickCoworkCalendarDate } from "./temporal-runtime-calendar";

type TemporalMode = "native" | "missing" | "incomplete";

const chromiumAvailable = await playwrightChromiumAvailable();
let browser: Browser | undefined;
let appStyles = "";
let polyfillScript = "";
let harnessScript = "";

beforeAll(async () => {
  if (!chromiumAvailable) return;
  const [styles, builtPolyfill] = await Promise.all([
    compileWorkspaceAppStyles(),
    buildTemporalPolyfill(),
  ]);
  appStyles = styles;
  polyfillScript = builtPolyfill.polyfill;

  const build = await Bun.build({
    entrypoints: [
      join(
        import.meta.dir,
        "../../shared/components/date-time/date-input.browser-harness.tsx"
      ),
    ],
    format: "iife",
    define: { "import.meta": "{}" },
    naming: "[name].[ext]",
    target: "browser",
  });
  if (!build.success) {
    throw new Error(build.logs.map(({ message }) => message).join("\n"));
  }
  const script = build.outputs.find(({ kind }) => kind === "entry-point");
  if (!script) {
    throw new Error("The date picker browser harness bundle was not emitted.");
  }

  harnessScript = await script.text();
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser?.close();
});

async function mountRealDateInput(
  page: Page,
  {
    deferHydration = false,
    temporalMode,
  }: {
    readonly deferHydration?: boolean;
    readonly temporalMode: TemporalMode;
  }
): Promise<string[]> {
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => {
    pageErrors.push(`${error.name}: ${error.message}`);
  });
  await page.route("**/*", (route) => route.abort());
  await page.setContent(
    '<!doctype html><html lang="en"><head><meta charset="utf-8"></head><body><div id="date-picker-test-root"></div></body></html>'
  );
  if (temporalMode === "missing") {
    await page.evaluate(() => {
      Reflect.deleteProperty(globalThis, "Temporal");
    });
  } else if (temporalMode === "incomplete") {
    await page.evaluate(() => {
      const partial = { ...globalThis.Temporal };
      Reflect.deleteProperty(partial, "PlainYearMonth");
      Object.defineProperty(globalThis, "Temporal", {
        configurable: true,
        writable: true,
        value: partial,
      });
    });
  }
  if (temporalMode !== "native") {
    await page.addScriptTag({ content: polyfillScript });
  }
  await page.addStyleTag({ content: appStyles });
  if (deferHydration) {
    await page.evaluate(() => {
      const root = document.getElementById("date-picker-test-root");
      if (!root) return;
      const placeholder = document.createElement("button");
      placeholder.type = "button";
      placeholder.setAttribute(
        "aria-label",
        "Reservation date: choose from the calendar"
      );
      root.append(placeholder);
    });
  } else {
    await page.addScriptTag({ content: harnessScript });
  }
  return pageErrors;
}

async function animateOpener(page: Page) {
  await page
    .getByRole("button", { name: "Reservation date: choose from the calendar" })
    .evaluate((button) => {
      button.animate(
        [{ transform: "translateX(0px)" }, { transform: "translateX(18px)" }],
        {
          direction: "alternate",
          duration: 390,
          iterations: Number.POSITIVE_INFINITY,
        }
      );
    });
}

test.skipIf(!chromiumAvailable)(
  "opens an animated trigger with Enter on the WebKit path and keeps Chromium pointer coverage",
  async () => {
    if (!browser) throw new Error("The acceptance browser has not launched.");

    for (const temporalMode of ["native", "missing", "incomplete"] as const) {
      for (const browserName of ["webkit", "chromium"] as const) {
        const page = await browser.newPage({
          locale: "en-US",
          timezoneId: "Europe/Prague",
          viewport: { height: 840, width: 1030 },
        });
        try {
          const pageErrors = await mountRealDateInput(page, { temporalMode });
          const field = page.getByRole("combobox", {
            exact: true,
            name: "Reservation date",
          });
          const previousValue = await field.inputValue();
          const opener = page.getByRole("button", {
            name: "Reservation date: choose from the calendar",
          });
          // Check which native input opened it without depending on the
          // browser timing out or on the wording of its error message.
          const activations = await opener.evaluateHandle((button) => {
            const events: string[] = [];
            button.addEventListener("keydown", (event) => {
              if (event.isTrusted && event instanceof KeyboardEvent)
                events.push(event.key);
            });
            button.addEventListener("pointerdown", (event) => {
              if (event.isTrusted) events.push("pointer");
            });
            return events;
          });
          if (browserName === "webkit") await animateOpener(page);
          await pickCoworkCalendarDate(page, { browserName });

          expect(await activations.jsonValue()).toEqual([
            browserName === "webkit" ? "Enter" : "pointer",
          ]);
          expect(await field.inputValue()).not.toBe(previousValue);
          expect(await field.getAttribute("aria-expanded")).toBe("false");
          expect(pageErrors).toEqual([]);
        } finally {
          await page.close();
        }
      }
    }
  },
  60_000
);

test.skipIf(!chromiumAvailable)(
  "waits for hydration and rejects an invisible or disabled keyboard trigger",
  async () => {
    if (!browser) throw new Error("The acceptance browser has not launched.");

    const delayedHydrationPage = await browser.newPage({
      locale: "en-US",
      timezoneId: "Europe/Prague",
    });
    try {
      const pageErrors = await mountRealDateInput(delayedHydrationPage, {
        deferHydration: true,
        temporalMode: "native",
      });
      // Start on an unhydrated button. React replaces it when the real form mounts.
      await Promise.all([
        pickCoworkCalendarDate(delayedHydrationPage, { browserName: "webkit" }),
        delayedHydrationPage.addScriptTag({ content: harnessScript }),
      ]);
      const field = delayedHydrationPage.getByRole("combobox", {
        exact: true,
        name: "Reservation date",
      });
      expect(await field.inputValue()).not.toBe("6/10/2099");
      expect(pageErrors).toEqual([]);
    } finally {
      await delayedHydrationPage.close();
    }

    for (const gate of ["invisible", "disabled"] as const) {
      const gatedPage = await browser.newPage({
        locale: "en-US",
        timezoneId: "Europe/Prague",
      });
      try {
        await mountRealDateInput(gatedPage, { temporalMode: "native" });
        await gatedPage
          .getByRole("button", {
            name: "Reservation date: choose from the calendar",
          })
          .evaluate((button, mode) => {
            if (!(button instanceof HTMLButtonElement)) return;
            if (mode === "invisible") {
              // Keep the button in the accessibility tree so hydration sees it,
              // then verify the explicit visibility assertion rejects a 0x0 trigger.
              button.style.width = "0px";
              button.style.height = "0px";
              button.style.padding = "0px";
              button.style.border = "0px";
              button.style.overflow = "hidden";
            }
            if (mode === "disabled") button.disabled = true;
          }, gate);

        const failure = await pickCoworkCalendarDate(gatedPage, {
          browserName: "webkit",
        }).then(
          () => undefined,
          (error: unknown) => error
        );
        expect(failure).toBeInstanceOf(Error);
        expect(String(failure)).toContain(
          gate === "invisible" ? "toBeVisible" : "toBeEnabled"
        );
      } finally {
        await gatedPage.close();
      }
    }
  },
  60_000
);
