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
