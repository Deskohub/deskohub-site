import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  type Browser,
  chromium,
  expect as expectInBrowser,
  type Page,
} from "@playwright/test";
import { m } from "@/features/i18n";
import { browserModuleStubPlugin } from "@/shared/testing/browser-module-stubs.test-utils";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";
import { compileWorkspaceAppStyles } from "@/shared/testing/workspace-app-styles.test-utils";

const harnessOrigin = "http://consent-banner.test";
const locale = "en-US" as const;
const phone = { height: 812, width: 375 } as const;
const desktop = { height: 900, width: 1280 } as const;

// The real banner, vendor library and pop-ups run in a real browser; only the
// session, which each test answers when it chooses, and the server are stubs.
const moduleStubs: Readonly<Record<string, string>> = {
  "next/navigation": `
    export const useParams = () => ({ locale: "en-US" });
    export const usePathname = () => "/en-US";
    export const useRouter = () => ({});
    export const useSearchParams = () => new URLSearchParams();
  `,
  "@/features/account/analytics-identity": `
    let identity = { status: "pending" };
    const listeners = new Set();
    window.addEventListener("answer-session", ({ detail }) => {
      identity = detail;
      for (const listener of listeners) listener();
    });
    export const getAnalyticsAccountIdentity = () => identity;
    export const subscribeAnalyticsAccountIdentity = (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    };
  `,
  "@/features/legal/actions": `
    export const resolveSilentAnalyticsGrantForDevice = async () => ({
      data: "2026-11-02T09:30:00.123Z",
    });
  `,
  "@/shared/utils/use-workspace-action": `
    export const useWorkspaceAction = (action) => ({ executeAsync: action });
  `,
};

const chromiumAvailable = await playwrightChromiumAvailable();
let browser: Browser | undefined;
let buildDirectory = "";
let script = "";
let styles = "";

beforeAll(async () => {
  if (!chromiumAvailable) return;
  buildDirectory = await mkdtemp(join(tmpdir(), "consent-banner-browser-"));
  const [build, appStyles] = await Promise.all([
    Bun.build({
      define: { "process.env": JSON.stringify({ NODE_ENV: "production" }) },
      entrypoints: [
        join(import.meta.dir, "consent-banner.browser-harness.tsx"),
      ],
      naming: "harness.[ext]",
      outdir: buildDirectory,
      plugins: [browserModuleStubPlugin(moduleStubs)],
      target: "browser",
    }),
    compileWorkspaceAppStyles(),
  ]);
  if (!build.success) throw new Error("The consent banner harness failed.");
  script = await readFile(join(buildDirectory, "harness.js"), "utf8");
  const vendorStyles = await readFile(
    join(buildDirectory, "harness.css"),
    "utf8"
  );
  styles = `${appStyles}\n${vendorStyles}`;
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  if (buildDirectory) await rm(buildDirectory, { recursive: true });
});

const banner = (page: Page) => page.locator("#cc-main .cm");
const announcement = (page: Page) =>
  page.getByRole("status").filter({
    hasText: m.cookieConsentConsentModalTitle({}, { locale }),
  });
const bannerHasFocus = (page: Page) =>
  page.evaluate(
    () =>
      document.getElementById("cc-main")?.contains(document.activeElement) ===
      true
  );

const answerSession = (
  page: Page,
  answer: { readonly status: string; readonly accountId?: string }
) =>
  page.evaluate((detail) => {
    window.dispatchEvent(new CustomEvent("answer-session", { detail }));
  }, answer);

/**
 * Answers the session, which shows the banner, and outlasts the vendor's two
 * focus attempts: 100ms after the call and at the end of its fade-in.
 */
const showBanner = async (page: Page) => {
  await expectInBrowser(banner(page)).toBeHidden();
  await answerSession(page, { status: "anonymous" });
  await expectInBrowser(banner(page)).toHaveCSS("opacity", "1");
  await page.waitForTimeout(300);
};

const bannerTest = (
  name: string,
  run: (page: Page) => Promise<void>,
  viewport: { readonly height: number; readonly width: number } = desktop
) =>
  test.skipIf(!chromiumAvailable)(name, async () => {
    if (!browser) throw new Error("The browser has not been launched.");
    const context = await browser.newContext({ viewport });
    try {
      // The vendor hides its banner from automated browsers.
      await context.addInitScript(() => {
        Object.defineProperty(navigator, "webdriver", { get: () => false });
      });
      await context.route(`${harnessOrigin}/`, (route) =>
        route.fulfill({
          body: '<!doctype html><html lang="en"><meta name="viewport" content="width=device-width"><div id="root"></div></html>',
          contentType: "text/html",
        })
      );
      const page = await context.newPage();
      const pageErrors: Error[] = [];
      page.on("pageerror", (error) => pageErrors.push(error));
      await page.goto(`${harnessOrigin}/`);
      await page.addStyleTag({ content: styles });
      await page.addScriptTag({ content: script, type: "module" });
      expect(pageErrors).toEqual([]);
      await expectInBrowser(page.locator("#cc-main")).toBeAttached();
      await run(page);
      expect(pageErrors).toEqual([]);
    } finally {
      await context.close();
    }
  });

const openCalendar = async (page: Page) => {
  await page
    .getByRole("button", {
      name: m.dateInputCalendarButtonLabel({ field: "Visit date" }, { locale }),
    })
    .click();
  const calendar = page.getByRole("dialog", { name: "Visit date" });
  await expectInBrowser(calendar).toBeVisible();
  return calendar;
};

describe("a banner that appears while the visitor is busy", () => {
  for (const [device, viewport] of [
    ["a phone", phone],
    ["a desktop", desktop],
  ] as const) {
    bannerTest(
      `leaves an open calendar open and focused on ${device}, and shows above it`,
      async (page) => {
        const calendar = await openCalendar(page);
        await showBanner(page);

        await expectInBrowser(calendar).toBeVisible();
        expect(
          await calendar.evaluate((node) =>
            node.contains(document.activeElement)
          )
        ).toBe(true);
        for (const button of await banner(page).getByRole("button").all()) {
          await button.click({ trial: true });
        }

        await page.keyboard.press("ArrowRight");
        await page.keyboard.press("Enter");
        await expectInBrowser(calendar).toBeHidden();
        await expectInBrowser(
          page.getByRole("combobox", { name: "Visit date" })
        ).not.toHaveValue("");
        await expectInBrowser(banner(page)).toBeVisible();
      },
      viewport
    );
  }

  bannerTest("doesn't interrupt typing", async (page) => {
    const name = page.getByRole("textbox", { name: "Visitor name" });
    await name.pressSequentially("Ada ");
    await showBanner(page);
    await page.keyboard.type("Lovelace");

    await expectInBrowser(name).toHaveValue("Ada Lovelace");
  });

  bannerTest(
    "doesn't interrupt typing that starts as the banner fades in",
    async (page) => {
      await answerSession(page, { status: "anonymous" });
      const name = page.getByRole("textbox", { name: "Visitor name" });
      await name.focus();
      await page.waitForTimeout(600);

      await expectInBrowser(name).toBeFocused();
    }
  );

  bannerTest("doesn't interrupt typing in a dialog", async (page) => {
    await page.getByRole("button", { name: "Open dialog" }).click();
    const note = page.getByRole("textbox", { name: "Visit note" });
    await note.pressSequentially("Two ");
    await showBanner(page);
    await page.keyboard.type("guests");

    await expectInBrowser(note).toHaveValue("Two guests");
  });

  for (const [trigger, popUp] of [
    [
      ["button", "Open menu"],
      ["menu", "Open menu"],
    ],
    [["combobox", "Open select"], ["listbox"]],
    [
      ["button", "Open dialog"],
      ["dialog", "Visit dialog"],
    ],
    [
      ["button", "Open sheet"],
      ["dialog", "Visit sheet"],
    ],
  ] as const) {
    bannerTest(
      `leaves an open ${popUp[0]} alone (${trigger[1]})`,
      async (page) => {
        await page.getByRole(trigger[0], { name: trigger[1] }).click();
        const openPopUp = page.getByRole(popUp[0], { name: popUp[1] });
        await expectInBrowser(openPopUp).toBeVisible();
        await page.evaluate(() => {
          document.addEventListener("focusin", ({ target }) => {
            if (target instanceof Element && target.closest("#cc-main")) {
              document.body.dataset.bannerTookFocus = "true";
            }
          });
        });
        await showBanner(page);

        await expectInBrowser(openPopUp).toBeVisible();
        expect(await bannerHasFocus(page)).toBe(false);
        await expectInBrowser(page.locator("body")).not.toHaveAttribute(
          "data-banner-took-focus"
        );
      }
    );
  }

  bannerTest(
    "is announced instead of focused, and stays reachable by keyboard",
    async (page) => {
      const calendar = await openCalendar(page);
      await showBanner(page);

      await expectInBrowser(announcement(page)).toHaveCount(1);
      // Nothing outside the banner is hidden from assistive technology.
      await expectInBrowser(banner(page)).not.toHaveAttribute("aria-modal");

      await page.keyboard.press("Escape");
      // Until it has closed, the calendar keeps Tab to itself.
      await expectInBrowser(calendar).toHaveCount(0);
      await expectInBrowser(
        page.getByRole("combobox", { name: "Visit date" })
      ).toBeFocused();
      for (let step = 0; step < 20; step += 1) {
        if (await bannerHasFocus(page)) break;
        await page.keyboard.press("Tab");
      }
      expect(await bannerHasFocus(page)).toBe(true);
      await banner(page)
        .getByRole("button", {
          name: m.cookieConsentConsentModalAcceptNecessaryBtn({}, { locale }),
        })
        .press("Enter");
      await expectInBrowser(banner(page)).toBeHidden();
      await expectInBrowser(announcement(page)).toHaveCount(0);
    }
  );
});

describe("a banner that appears while nothing is in use", () => {
  bannerTest("takes focus on an untouched page", async (page) => {
    await showBanner(page);

    expect(await bannerHasFocus(page)).toBe(true);
    await expectInBrowser(announcement(page)).toHaveCount(0);
  });

  bannerTest("takes focus from a control at rest", async (page) => {
    await page.getByRole("button", { name: "Plain button" }).focus();
    await showBanner(page);

    expect(await bannerHasFocus(page)).toBe(true);
  });
});

bannerTest(
  "a banner the account's grant closes leaves focus where the visitor moved it",
  async (page) => {
    await page.getByRole("textbox", { name: "Visitor name" }).focus();
    await showBanner(page);
    const calendar = await openCalendar(page);
    await answerSession(page, {
      accountId: "consent-banner-account",
      status: "authenticated",
    });

    await expectInBrowser(banner(page)).toBeHidden();
    await expectInBrowser(calendar).toBeVisible();
  }
);
