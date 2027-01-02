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
  [import.meta.dir]:
    'export const mutateDiscountAdmin = async () => ({ notice: "Saved" });',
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

for (const route of ["/create-code", "/create-voucher"] as const) {
  test.skipIf(!chromiumAvailable)(
    `${route}: Escape and discard asks once and traverses back cleanly`,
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
        await firstTextInput(page).fill("Synthetic draft");

        const outcomes: boolean[] = [true, false, false];
        let prompts = 0;
        page.on("dialog", async (confirmDialog) => {
          const accept = outcomes[prompts] ?? false;
          prompts += 1;
          if (accept) await confirmDialog.accept();
          else await confirmDialog.dismiss();
        });

        // Prompt 1 (Escape on dialog) accepted; Prompt 2 (sibling editor on Back)
        // declined -> navigation cancelled and both remain open & protected.
        await page.keyboard.press("Escape");
        await page.waitForTimeout(200);
        expect(prompts).toBe(2);
        expect(pathnameOf(page)).toBe(route);
        expect(await dialog.isVisible()).toBe(true);

        // A later direct browser Back still prompts (approval was one-shot).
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
