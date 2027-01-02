import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { type Browser, chromium, type Page } from "@playwright/test";
import { m } from "@/features/administration/i18n";
import { browserModuleStubPlugin } from "@/shared/testing/browser-module-stubs.test-utils";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";

const appDirectory = resolve(import.meta.dir, "../../..");
const harnessOrigin = "http://customer-dialogs.test";

// Mirrors Next 16's AppRouterInstance.back(), which calls window.history.back().
const moduleStubs: Readonly<Record<string, string>> = {
  "next/navigation": `
    const router = {
      back() { window.history.back(); },
      forward() {},
      prefetch() {},
      push(href) { window.history.pushState({}, "", href); },
      refresh() {},
      replace(href) { window.history.replaceState({}, "", href); },
    };
    export const useRouter = () => router;
  `,
};

const serverActionStubs: Readonly<Record<string, string>> = {
  [import.meta.dir]: `
    export const mutateDiscountAdmin = async () => {
      globalThis.__mutationCalls = (globalThis.__mutationCalls ?? 0) + 1;
      const delayMs = globalThis.__mutationDelayMs ?? 0;
      if (delayMs > 0) await new Promise((resolve) => setTimeout(resolve, delayMs));
      return globalThis.__mutationResult ?? { data: { notice: "Saved" } };
    };
  `,
  [resolve(appDirectory, "features/administration")]:
    "export const searchAdministrationCustomers = async () => ({});",
};

const serverActionsStubPlugin: Bun.BunPlugin = {
  name: "customer-dialogs-server-actions-stub",
  setup(build) {
    const namespace = "customer-dialogs-server-actions-stub";
    build.onResolve({ filter: /^\.\/actions$/ }, (args) =>
      Object.hasOwn(serverActionStubs, dirname(args.importer))
        ? { namespace, path: dirname(args.importer) }
        : undefined
    );
    build.onLoad({ filter: /.*/, namespace }, (args) => ({
      contents: serverActionStubs[args.path] ?? "",
      loader: "js",
    }));
  },
};

const chromiumAvailable = await playwrightChromiumAvailable();
let browser: Browser | undefined;
let bundleDirectory: string | undefined;
let bundlePath: string | undefined;

beforeAll(async () => {
  if (!chromiumAvailable) return;
  bundleDirectory = await mkdtemp(join(tmpdir(), "customer-dialogs-"));
  const build = await Bun.build({
    define: {
      "import.meta": "{}",
      "process.env.NODE_ENV": JSON.stringify("production"),
    },
    entrypoints: [
      join(import.meta.dir, "customer-dialogs.browser-harness.tsx"),
    ],
    format: "iife",
    minify: true,
    naming: "[name]-[hash].[ext]",
    outdir: bundleDirectory,
    plugins: [serverActionsStubPlugin, browserModuleStubPlugin(moduleStubs)],
    target: "browser",
  });
  if (!build.success) {
    throw new Error(
      `The customer dialogs harness failed to build:\n${build.logs
        .map((log) => log.message)
        .join("\n")}`
    );
  }
  const entry = build.outputs.find((output) => output.kind === "entry-point");
  if (!entry) throw new Error("The customer dialogs harness has no entry.");
  bundlePath = entry.path;
  browser = await chromium.launch({ headless: true });
});

afterAll(async () => {
  await browser?.close();
  if (bundleDirectory) {
    await rm(bundleDirectory, { force: true, recursive: true });
  }
});

async function openInterceptedDialog(
  page: Page,
  {
    route,
    withOtherEditor = false,
  }: {
    readonly route: "/create-code" | "/create-voucher";
    readonly withOtherEditor?: boolean;
  }
) {
  if (!bundlePath) throw new Error("Bundle is not ready.");
  await page.route(`${harnessOrigin}/**`, (routeRequest) =>
    routeRequest.fulfill({
      body: '<!doctype html><html lang="en-US"><head><meta charset="utf-8"></head><body><div id="customer-dialogs-root"></div></body></html>',
      contentType: "text/html; charset=utf-8",
    })
  );
  const pageErrors: string[] = [];
  page.on("pageerror", (error) => pageErrors.push(error.message));
  const query = withOtherEditor ? "?other=1" : "";
  await page.goto(`${harnessOrigin}/${query}`);
  await page.evaluate(
    (nextUrl) => history.pushState({}, "", nextUrl),
    `${route}${query}`
  );
  await page.addScriptTag({
    content: "globalThis.process = { env: { NODE_ENV: 'production' } };",
  });
  await page.addScriptTag({ path: bundlePath });
  const dialog = page.getByRole("dialog").first();
  await dialog.waitFor({ state: "visible", timeout: 10_000 });
  expect(pageErrors).toEqual([]);
  return dialog;
}

const firstTextInput = (page: Page) =>
  page
    .getByRole("dialog")
    .first()
    .locator("input:not([type]), input[type=text]")
    .first();

const pathnameOf = (page: Page) => new URL(page.url()).pathname;

const validFromDateInput = (page: Page) =>
  page
    .getByRole("dialog")
    .first()
    .getByLabel(m.discountsValidFromLabel({}, { locale: "en-US" }), {
      exact: true,
    });

const validFromTimeInput = (page: Page) =>
  page
    .getByRole("dialog")
    .first()
    .getByLabel(m.discountsValidFromTimeLabel({}, { locale: "en-US" }), {
      exact: true,
    });

const mutationCallsOf = (page: Page) =>
  page.evaluate(() => Number(Reflect.get(globalThis, "__mutationCalls") ?? 0));

async function fillValidAndSubmit(
  page: Page,
  route: "/create-code" | "/create-voucher"
) {
  const dialog = page.getByRole("dialog").first();
  if (route === "/create-code") {
    await dialog
      .getByLabel(m.discountsCodeLabel({}, { locale: "en-US" }), {
        exact: true,
      })
      .fill("SUMMER50");
    await dialog
      .getByRole("button", {
        name: m.discountsCodeCreateSubmit({}, { locale: "en-US" }),
      })
      .click();
    return;
  }
  await dialog
    .getByLabel(m.discountsVoucherValueLabel({}, { locale: "en-US" }), {
      exact: true,
    })
    .fill("1000");
  await dialog
    .getByLabel(m.discountsCodeLabel({}, { locale: "en-US" }), { exact: true })
    .fill("VOUCH50");
  await dialog
    .getByRole("button", {
      name: m.discountsVoucherCreateSubmit({}, { locale: "en-US" }),
    })
    .click();
}

for (const route of ["/create-code", "/create-voucher"] as const) {
  test.skipIf(!chromiumAvailable)(
    `${route}: Escape and discard resets the form, asks once, and traverses back cleanly`,
    async () => {
      if (!browser) throw new Error("Browser is not ready.");
      const page = await browser.newPage();
      try {
        const dialog = await openInterceptedDialog(page, { route });
        let prompts = 0;
        page.on("dialog", async (confirmDialog) => {
          prompts += 1;
          await confirmDialog.accept();
        });

        await firstTextInput(page).fill("Synthetic draft");
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });

        expect(prompts).toBe(1);
        expect(pathnameOf(page)).toBe("/");
      } finally {
        await page.close();
      }
    }
  );

  test.skipIf(!chromiumAvailable)(
    `${route}: quick Escape then Back asks only once because the form was discarded`,
    async () => {
      if (!browser) throw new Error("Browser is not ready.");
      const page = await browser.newPage();
      try {
        // Two same-document history steps before the modal so Escape returns to
        // /customer and an immediate Back reaches / without leaving the origin.
        const dialog = await openInterceptedDialog(page, { route });
        await page.evaluate((nextRoute) => {
          history.replaceState({}, "", "/customer");
          history.pushState({}, "", nextRoute);
        }, route);
        let prompts = 0;
        page.on("dialog", async (confirmDialog) => {
          prompts += 1;
          await confirmDialog.accept();
        });

        await firstTextInput(page).fill("Synthetic draft");
        await page.keyboard.press("Escape");
        await page.evaluate(() => window.history.back());
        await dialog.waitFor({ state: "hidden" });

        expect(prompts).toBe(1);
        expect(pathnameOf(page)).toBe("/");
      } finally {
        await page.close();
      }
    }
  );

  test.skipIf(!chromiumAvailable)(
    `${route}: after Escape removes only a URL fragment, new typing is still guarded on Back`,
    async () => {
      if (!browser) throw new Error("Browser is not ready.");
      const page = await browser.newPage();
      try {
        const dialog = await openInterceptedDialog(page, { route });
        const initialValue = await firstTextInput(page).inputValue();
        let prompts = 0;
        page.on("dialog", async (confirmDialog) => {
          prompts += 1;
          if (prompts === 1) await confirmDialog.accept();
          else await confirmDialog.dismiss();
        });

        await firstTextInput(page).fill("Synthetic");
        await page.evaluate(() => {
          window.location.hash = "section";
        });
        await page.waitForTimeout(100);

        // Escape confirms discarding "Synthetic", resets the form, and Back
        // removes only #section, leaving the dialog open and clean.
        await page.keyboard.press("Escape");
        await page.waitForTimeout(100);
        expect(prompts).toBe(1);
        expect(await dialog.isVisible()).toBe(true);
        expect(new URL(page.url()).hash).toBe("");
        expect(await firstTextInput(page).inputValue()).toBe(initialValue);

        // Typing a new draft immediately makes the form dirty again and Back
        // must ask about it (and declining preserves the new draft).
        await firstTextInput(page).fill("x");
        expect(await firstTextInput(page).inputValue()).toBe("x");
        await page.evaluate(() => window.history.back());
        await page.waitForTimeout(200);

        expect(prompts).toBe(2);
        expect(pathnameOf(page)).toBe(route);
        expect(await dialog.isVisible()).toBe(true);
        expect(await firstTextInput(page).inputValue()).toBe("x");
      } finally {
        await page.close();
      }
    }
  );

  test.skipIf(!chromiumAvailable)(
    `${route}: declining Escape keeps the dialog open and preserves the draft`,
    async () => {
      if (!browser) throw new Error("Browser is not ready.");
      const page = await browser.newPage();
      try {
        const dialog = await openInterceptedDialog(page, { route });
        let prompts = 0;
        page.on("dialog", async (confirmDialog) => {
          prompts += 1;
          await confirmDialog.dismiss();
        });

        await firstTextInput(page).fill("Synthetic draft");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(150);

        expect(prompts).toBe(1);
        expect(pathnameOf(page)).toBe(route);
        expect(await dialog.isVisible()).toBe(true);
        expect(await firstTextInput(page).inputValue()).toBe("Synthetic draft");
      } finally {
        await page.close();
      }
    }
  );

  test.skipIf(!chromiumAvailable)(
    `${route}: direct browser Back asks once and respects decline then accept`,
    async () => {
      if (!browser) throw new Error("Browser is not ready.");
      const page = await browser.newPage();
      try {
        const dialog = await openInterceptedDialog(page, { route });
        let prompts = 0;
        let acceptNext = false;
        page.on("dialog", async (confirmDialog) => {
          prompts += 1;
          if (acceptNext) await confirmDialog.accept();
          else await confirmDialog.dismiss();
        });

        await firstTextInput(page).fill("Synthetic draft");

        // First Back is declined: dialog and route stay put.
        await page.evaluate(() => window.history.back());
        await page.waitForTimeout(150);
        expect(prompts).toBe(1);
        expect(pathnameOf(page)).toBe(route);
        expect(await dialog.isVisible()).toBe(true);

        // Second Back is accepted: leaves once with no extra prompt.
        acceptNext = true;
        await page.evaluate(() => window.history.back());
        await dialog.waitFor({ state: "hidden" });
        expect(prompts).toBe(2);
        expect(pathnameOf(page)).toBe("/");
      } finally {
        await page.close();
      }
    }
  );

  test.skipIf(!chromiumAvailable)(
    `${route}: discarding the dialog still protects another unsaved editor`,
    async () => {
      if (!browser) throw new Error("Browser is not ready.");
      const page = await browser.newPage();
      try {
        const dialog = await openInterceptedDialog(page, {
          route,
          withOtherEditor: true,
        });
        const initialValue = await firstTextInput(page).inputValue();
        await firstTextInput(page).fill("Synthetic draft");

        const outcomes: boolean[] = [true, false, false];
        let prompts = 0;
        page.on("dialog", async (confirmDialog) => {
          const accept = outcomes[prompts] ?? false;
          prompts += 1;
          if (accept) await confirmDialog.accept();
          else await confirmDialog.dismiss();
        });

        // Prompt 1 (Escape on dialog) accepted and form reset; Prompt 2
        // (sibling editor on Back) declined -> stays on route with sibling
        // still protected.
        await page.keyboard.press("Escape");
        await page.waitForTimeout(200);
        expect(prompts).toBe(2);
        expect(pathnameOf(page)).toBe(route);
        expect(await dialog.isVisible()).toBe(true);
        expect(await firstTextInput(page).inputValue()).toBe(initialValue);

        // A later direct browser Back still prompts for the sibling editor.
        await page.evaluate(() => window.history.back());
        await page.waitForTimeout(150);
        expect(prompts).toBe(3);
        expect(pathnameOf(page)).toBe(route);
      } finally {
        await page.close();
      }
    }
  );

  test.skipIf(!chromiumAvailable)(
    `${route}: saving with a second unsaved editor keeps reload protected and leaves the saved dialog unlocked`,
    async () => {
      if (!browser) throw new Error("Browser is not ready.");
      const page = await browser.newPage();
      try {
        const dialog = await openInterceptedDialog(page, {
          route,
          withOtherEditor: true,
        });
        await page.evaluate(() => {
          Object.assign(globalThis, {
            __mutationDelayMs: 120,
            __mutationResult: { data: { notice: "Saved" } },
          });
        });

        const dialogEvents: string[] = [];
        let acceptNext = false;
        page.on("dialog", async (confirmDialog) => {
          dialogEvents.push(confirmDialog.type());
          if (acceptNext) await confirmDialog.accept();
          else await confirmDialog.dismiss();
        });

        await fillValidAndSubmit(page, route);
        await dialog.getByText("Saved").waitFor({ state: "visible" });
        await page.waitForTimeout(150);

        // Prompt 1: sibling editor on router.back(), declined.
        expect(dialogEvents).toEqual(["confirm"]);
        expect(pathnameOf(page)).toBe(route);
        expect(await dialog.isVisible()).toBe(true);
        // Saved dialog must NOT remain inert/locked.
        expect(
          await page.evaluate(() => document.querySelector("[inert]") !== null)
        ).toBe(false);

        // Reloading must still warn for the dirty sibling editor (no unload waiver).
        expect(
          await page.evaluate(
            () =>
              !window.dispatchEvent(
                new Event("beforeunload", { cancelable: true })
              )
          )
        ).toBe(true);
        await page.reload({ timeout: 1500 }).catch(() => {});
        expect(dialogEvents).toEqual(["confirm", "beforeunload"]);
        expect(await dialog.isVisible()).toBe(true);

        // Closing the saved dialog works cleanly: only the sibling editor asks,
        // and accepting closes the dialog and returns to /.
        acceptNext = true;
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        expect(dialogEvents).toEqual(["confirm", "beforeunload", "confirm"]);
        expect(pathnameOf(page)).toBe("/");
      } finally {
        await page.close();
      }
    }
  );

  test.skipIf(!chromiumAvailable)(
    `${route}: half-entered date clears on discard when a sibling prompt is declined, and the next submit without dates runs once`,
    async () => {
      if (!browser) throw new Error("Browser is not ready.");
      const page = await browser.newPage();
      try {
        const dialog = await openInterceptedDialog(page, {
          route,
          withOtherEditor: true,
        });
        const initialValue = await firstTextInput(page).inputValue();
        let prompts = 0;
        page.on("dialog", async (confirmDialog) => {
          prompts += 1;
          if (prompts === 1) await confirmDialog.accept();
          else await confirmDialog.dismiss();
        });

        await firstTextInput(page).fill("777");
        const dateInput = validFromDateInput(page);
        const timeInput = validFromTimeInput(page);
        await dateInput.fill("06/10/2099");
        await dateInput.press("Tab");
        expect(await dateInput.inputValue()).toBe("6/10/2099");
        expect(await timeInput.inputValue()).toBe("");

        // Prompt 1 (dialog discard) accepted, Prompt 2 (sibling) declined:
        // dialog stays open, its native form resets both date and time to empty,
        // and the sibling editor keeps its unsaved value.
        await page.keyboard.press("Escape");
        await page.waitForTimeout(160);
        expect(prompts).toBe(2);
        expect(await dialog.isVisible()).toBe(true);
        expect(await firstTextInput(page).inputValue()).toBe(initialValue);
        expect(await dateInput.inputValue()).toBe("");
        expect(await timeInput.inputValue()).toBe("");
        expect(await page.locator("#other-unsaved-editor").inputValue()).toBe(
          "Unsaved sibling"
        );

        // Submitting the next valid form without dates succeeds in one call.
        await fillValidAndSubmit(page, route);
        await dialog.getByText("Saved").waitFor({ state: "visible" });
        expect(await mutationCallsOf(page)).toBe(1);
      } finally {
        await page.close();
      }
    }
  );

  test.skipIf(!chromiumAvailable)(
    `${route}: half-entered date clears on discard when Back removes only a URL fragment, and the next submit without dates runs once`,
    async () => {
      if (!browser) throw new Error("Browser is not ready.");
      const page = await browser.newPage();
      try {
        const dialog = await openInterceptedDialog(page, { route });
        const initialValue = await firstTextInput(page).inputValue();
        let prompts = 0;
        page.on("dialog", async (confirmDialog) => {
          prompts += 1;
          await confirmDialog.accept();
        });

        await firstTextInput(page).fill("777");
        await page.evaluate(() => {
          window.location.hash = "section";
        });
        const dateInput = validFromDateInput(page);
        const timeInput = validFromTimeInput(page);
        await dateInput.fill("06/10/2099");
        await dateInput.press("Tab");
        expect(await dateInput.inputValue()).toBe("6/10/2099");
        expect(await timeInput.inputValue()).toBe("");

        // Escape confirms discard, removes only #section, and clears both
        // date and time on the dialog's form so the form is clean.
        await page.keyboard.press("Escape");
        await page.waitForTimeout(160);
        expect(prompts).toBe(1);
        expect(new URL(page.url()).hash).toBe("");
        expect(await dialog.isVisible()).toBe(true);
        expect(await firstTextInput(page).inputValue()).toBe(initialValue);
        expect(await dateInput.inputValue()).toBe("");
        expect(await timeInput.inputValue()).toBe("");
        expect(
          await page.evaluate(
            () =>
              !window.dispatchEvent(
                new Event("beforeunload", { cancelable: true })
              )
          )
        ).toBe(false);

        // Submitting the next valid form without dates succeeds in one call.
        await fillValidAndSubmit(page, route);
        await dialog.waitFor({ state: "hidden" });
        expect(await mutationCallsOf(page)).toBe(1);
        expect(pathnameOf(page)).toBe("/");
      } finally {
        await page.close();
      }
    }
  );

  test.skipIf(!chromiumAvailable)(
    `${route}: a half-entered date as the only change guards immediate Tab then Escape with zero delay (20 trials, 0 losses)`,
    async () => {
      if (!browser) throw new Error("Browser is not ready.");
      const page = await browser.newPage();
      try {
        for (let trial = 0; trial < 20; trial += 1) {
          const dialog = await openInterceptedDialog(page, { route });
          let prompts = 0;
          const onDialog = async (confirmDialog: {
            readonly dismiss: () => Promise<void>;
          }) => {
            prompts += 1;
            await confirmDialog.dismiss();
          };
          page.on("dialog", onDialog);
          try {
            const dateInput = validFromDateInput(page);
            await page.waitForTimeout(50);
            await dateInput.evaluate((element) => {
              document.addEventListener(
                "keydown",
                (event) => {
                  if (event.key !== "Escape") return;
                  const active = document.activeElement;
                  Reflect.set(globalThis, "__atEscape", [
                    element instanceof HTMLInputElement ? element.value : "",
                    element === active,
                    active instanceof HTMLInputElement ||
                    active instanceof HTMLButtonElement
                      ? active.type
                      : "",
                    document
                      .querySelector('input[name="validFrom"]')
                      ?.getAttribute("value") ?? "",
                  ]);
                },
                true
              );
            });

            await dateInput.fill("06/10/2099");
            await dateInput.press("Tab");
            // Zero delay between Tab and Escape: the guard must already know
            // about the committed date in the same event.
            await page.keyboard.press("Escape");
            await page.waitForTimeout(80);

            expect(prompts).toBe(1);
            expect(await dialog.isVisible()).toBe(true);
            expect(await dateInput.inputValue()).toBe("6/10/2099");
            expect(
              await page.evaluate(() => Reflect.get(globalThis, "__atEscape"))
            ).toEqual(["6/10/2099", false, "button", ""]);
          } finally {
            page.off("dialog", onDialog);
          }
        }
      } finally {
        await page.close();
      }
    },
    30_000
  );

  test.skipIf(!chromiumAvailable)(
    `${route}: a half-entered date or time-first entry guards immediate Escape, keeps on decline, and clears on discard`,
    async () => {
      if (!browser) throw new Error("Browser is not ready.");
      const page = await browser.newPage();
      try {
        const dialog = await openInterceptedDialog(page, { route });
        await page.evaluate(() => {
          window.location.hash = "section";
        });
        let prompts = 0;
        let acceptNext = false;
        page.on("dialog", async (confirmDialog) => {
          prompts += 1;
          if (acceptNext) await confirmDialog.accept();
          else await confirmDialog.dismiss();
        });

        const dateInput = validFromDateInput(page);
        const timeInput = validFromTimeInput(page);

        // Date alone -> immediate Escape (no delay): declining preserves it.
        await dateInput.fill("06/10/2099");
        await dateInput.press("Tab");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(100);
        expect(prompts).toBe(1);
        expect(await dialog.isVisible()).toBe(true);
        expect(await dateInput.inputValue()).toBe("6/10/2099");

        // Accepting Escape removes #section and clears both date and time so
        // the form is clean again.
        acceptNext = true;
        await page.keyboard.press("Escape");
        await page.waitForTimeout(120);
        expect(prompts).toBe(2);
        expect(new URL(page.url()).hash).toBe("");
        expect(await dialog.isVisible()).toBe(true);
        expect(await dateInput.inputValue()).toBe("");
        expect(await timeInput.inputValue()).toBe("");

        // Time first (no date) -> immediate Escape: declining keeps the time,
        // then adding a date completes the value and agreeing clears both.
        await page.evaluate(() => {
          window.location.hash = "section";
        });
        acceptNext = false;
        await timeInput.fill("10:30");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(100);
        expect(prompts).toBe(3);
        expect(await dialog.isVisible()).toBe(true);
        expect(await timeInput.inputValue()).toBe("10:30");
        expect(await dateInput.inputValue()).toBe("");

        // Completing with a date keeps the form guarded (now via committed
        // value); declining keeps both, accepting removes #section and clears
        // both so a subsequent Escape closes with zero prompts.
        await dateInput.fill("06/10/2099");
        await dateInput.press("Tab");
        await page.keyboard.press("Escape");
        await page.waitForTimeout(100);
        expect(prompts).toBe(4);
        expect(await dialog.isVisible()).toBe(true);
        expect(await dateInput.inputValue()).toBe("6/10/2099");
        expect(await timeInput.inputValue()).toBe("10:30");

        acceptNext = true;
        await page.keyboard.press("Escape");
        await page.waitForTimeout(120);
        expect(prompts).toBe(5);
        expect(new URL(page.url()).hash).toBe("");
        expect(await dialog.isVisible()).toBe(true);
        expect(await dateInput.inputValue()).toBe("");
        expect(await timeInput.inputValue()).toBe("");

        // Clean form now closes immediately with zero extra prompts.
        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });
        expect(prompts).toBe(5);
        expect(pathnameOf(page)).toBe("/");
      } finally {
        await page.close();
      }
    }
  );

  test.skipIf(!chromiumAvailable)(
    `${route}: untouched dialog closes on Escape without prompting`,
    async () => {
      if (!browser) throw new Error("Browser is not ready.");
      const page = await browser.newPage();
      try {
        const dialog = await openInterceptedDialog(page, { route });
        let prompts = 0;
        page.on("dialog", async (confirmDialog) => {
          prompts += 1;
          await confirmDialog.accept();
        });

        await page.keyboard.press("Escape");
        await dialog.waitFor({ state: "hidden" });

        expect(prompts).toBe(0);
        expect(pathnameOf(page)).toBe("/");
      } finally {
        await page.close();
      }
    }
  );
}

test.skipIf(!chromiumAvailable)(
  "/create-code: Cancel button asks once when dirty and respects decline",
  async () => {
    if (!browser) throw new Error("Browser is not ready.");
    const page = await browser.newPage();
    try {
      const dialog = await openInterceptedDialog(page, {
        route: "/create-code",
      });
      const cancelButton = dialog.getByRole("button", {
        name: m.discountsCancel({}, { locale: "en-US" }),
      });
      let prompts = 0;
      let acceptNext = false;
      page.on("dialog", async (confirmDialog) => {
        prompts += 1;
        if (acceptNext) await confirmDialog.accept();
        else await confirmDialog.dismiss();
      });

      await firstTextInput(page).fill("SUMMER50");
      await cancelButton.click();
      await page.waitForTimeout(150);
      expect(prompts).toBe(1);
      expect(pathnameOf(page)).toBe("/create-code");
      expect(await dialog.isVisible()).toBe(true);

      acceptNext = true;
      await cancelButton.click();
      await dialog.waitFor({ state: "hidden" });
      expect(prompts).toBe(2);
      expect(pathnameOf(page)).toBe("/");
    } finally {
      await page.close();
    }
  }
);
