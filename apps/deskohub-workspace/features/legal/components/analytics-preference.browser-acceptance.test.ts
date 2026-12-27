import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { testEmailAddress } from "@deskohub/test-email";
import {
  type Browser,
  chromium,
  expect as expectInBrowser,
  type Page,
  type Route,
} from "@playwright/test";
import { m } from "@/features/i18n";
import { browserModuleStubPlugin } from "@/shared/testing/browser-module-stubs.test-utils";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";

const harnessOrigin = "http://analytics-preference.test";
const locale = "en-US" as const;

// The session check, the consent library and every consent component run as
// they do on the site; only the Server Actions are stubs, which each test
// answers as requests to /actions/<name>.
const moduleStubs: Readonly<Record<string, string>> = {
  "next/navigation": `
    export const useParams = () => ({ locale: "en-US" });
    export const usePathname = () => "/en-US/account/legal";
    export const useRouter = () => ({});
    export const useSearchParams = () => new URLSearchParams();
    export const unstable_rethrow = () => undefined;
  `,
  "@/features/legal/actions": `
    const call = async (action, input) =>
      (await fetch("/actions/" + action, {
        method: "POST",
        body: JSON.stringify(input),
      })).json();
    export const saveAccountAnalyticsPreference = (input) => call("save", input);
    export const readSignedInAccountAnalyticsPreference = (input) =>
      call("read", input);
    export const recordDeviceAnalyticsConsent = (input) =>
      call("record", input);
    export const resolveSilentAnalyticsGrantForDevice = async () => ({
      data: null,
    });
  `,
};

const chromiumAvailable = await playwrightChromiumAvailable();
let browser: Browser | undefined;
let buildDirectory = "";
let script = "";

beforeAll(async () => {
  if (!chromiumAvailable) return;
  buildDirectory = await mkdtemp(join(tmpdir(), "analytics-preference-"));
  const build = await Bun.build({
    define: { "process.env": JSON.stringify({ NODE_ENV: "production" }) },
    entrypoints: [
      join(import.meta.dir, "analytics-preference.browser-harness.tsx"),
    ],
    naming: "harness.[ext]",
    outdir: buildDirectory,
    plugins: [browserModuleStubPlugin(moduleStubs)],
    target: "browser",
  });
  if (!build.success) throw new Error("The preference harness failed.");
  script = await readFile(join(buildDirectory, "harness.js"), "utf8");
  browser = await chromium.launch();
});

afterAll(async () => {
  await browser?.close();
  if (buildDirectory) await rm(buildDirectory, { recursive: true });
});

const accountSwitch = (page: Page) =>
  page.getByRole("switch", {
    exact: true,
    name: m.analyticsPreferenceTitle({}, { locale }),
  });
const marketingSwitch = (page: Page) =>
  page.getByRole("switch", {
    exact: true,
    name: m.cookieSettingsMarketingTitle({}, { locale }),
  });
const deviceSwitch = (page: Page) =>
  page.getByRole("switch", {
    exact: true,
    name: m.cookieSettingsAnalyticsTitle({}, { locale }),
  });

const signedInSession = () => ({
  session: {
    id: "session-a",
    token: "synthetic",
    userId: "account-a",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
    expiresAt: new Date(Date.now() + 3_600_000).toISOString(),
  },
  user: {
    id: "account-a",
    email: testEmailAddress("analytics-preference"),
    emailVerified: true,
    name: "",
    createdAt: new Date().toISOString(),
    updatedAt: new Date().toISOString(),
  },
});

const savedNow = () => ({
  accountId: "account-a",
  decidedAt: new Date().toISOString(),
});

test.skipIf(!chromiumAvailable).each([
  { failure: "is rate limited", fail: "429" },
  { failure: "loses its connection", fail: "offline" },
  { failure: "is still running and answers later", fail: "late" },
])(
  "a withdrawal stops analytics on the device although the session check $failure",
  async ({ fail }) => {
    if (!browser) throw new Error("The browser has not been launched.");
    const context = await browser.newContext();
    try {
      let checksHeldBack = false;
      let laterChecks = 0;
      const answerLateChecks = Promise.withResolvers<void>();
      await context.route(`${harnessOrigin}/**`, async (route) => {
        const { pathname } = new URL(route.request().url());
        if (pathname.startsWith("/actions/")) {
          return route.fulfill({
            json: { data: pathname === "/actions/save" ? savedNow() : null },
          });
        }
        if (pathname !== "/api/auth/get-session") {
          return route.fulfill({
            body: '<!doctype html><html lang="en"><div id="root"></div></html>',
            contentType: "text/html",
          });
        }
        if (!checksHeldBack) return route.fulfill({ json: signedInSession() });
        laterChecks += 1;
        if (fail === "late") {
          const answer = signedInSession();
          await answerLateChecks.promise;
          return route.fulfill({ json: answer });
        }
        return fail === "429"
          ? route.fulfill({ json: {}, status: 429 })
          : route.abort("connectionfailed");
      });
      const page = await context.newPage();
      const firstCheck = page.waitForResponse("**/api/auth/get-session**");
      await page.goto(`${harnessOrigin}/`);
      await page.addScriptTag({ content: script, type: "module" });
      await firstCheck;

      checksHeldBack = true;
      await accountSwitch(page).click();
      await expectInBrowser(deviceSwitch(page)).toBeChecked();
      // Returning to the tab checks the session again.
      await page.evaluate(() => window.dispatchEvent(new Event("focus")));
      await expectInBrowser.poll(() => laterChecks).toBeGreaterThan(0);
      if (fail !== "late") await page.waitForLoadState("networkidle");

      await expectInBrowser(accountSwitch(page)).toBeEnabled();
      await accountSwitch(page).click();
      await expectInBrowser(accountSwitch(page)).toBeEnabled();
      await expectInBrowser(accountSwitch(page)).not.toBeChecked();
      await expectInBrowser(deviceSwitch(page)).not.toBeChecked();

      if (fail === "late") {
        const lateAnswer = page.waitForResponse("**/api/auth/get-session**");
        answerLateChecks.resolve();
        await lateAnswer;
        await page.waitForLoadState("networkidle");
        await expectInBrowser(deviceSwitch(page)).not.toBeChecked();
      }
      const [saved] = (await context.cookies()).filter(
        ({ name }) => name === "cc_cookie"
      );
      expect(decodeURIComponent(saved?.value ?? "")).toContain(
        '"categories":["necessary"]'
      );
    } finally {
      await context.close();
    }
  }
);

/**
 * Opens the page for an account whose preference is on, on a device that
 * accepts analytics. `answerSave` answers the account's next save; `recorded`
 * lists what the device asked the account to record since.
 */
const withAcceptedAnalytics = async (
  answerSave: (route: Route) => Promise<void>,
  run: (page: Page, recorded: readonly string[]) => Promise<void>
) => {
  if (!browser) throw new Error("The browser has not been launched.");
  const context = await browser.newContext();
  try {
    const recorded: string[] = [];
    // The account decides here, so a read answers what a save recorded.
    let accountGranted = true;
    await context.route(`${harnessOrigin}/**`, async (route) => {
      const { pathname } = new URL(route.request().url());
      if (pathname === "/api/auth/get-session") {
        return route.fulfill({ json: signedInSession() });
      }
      if (pathname === "/actions/save") {
        accountGranted = false;
        return answerSave(route);
      }
      if (pathname === "/actions/read") {
        return route.fulfill({
          json: { data: { accountId: "account-a", granted: accountGranted } },
        });
      }
      if (pathname === "/actions/record") {
        recorded.push(route.request().postData() ?? "");
        return route.fulfill({ json: { data: null } });
      }
      return route.fulfill({
        body: '<!doctype html><html lang="en"><div id="root"></div></html>',
        contentType: "text/html",
      });
    });
    const page = await context.newPage();
    const firstCheck = page.waitForResponse("**/api/auth/get-session**");
    await page.goto(`${harnessOrigin}/?granted`);
    await page.addScriptTag({ content: script, type: "module" });
    await firstCheck;
    await deviceSwitch(page).click();
    await expectInBrowser(deviceSwitch(page)).toBeChecked();
    await expectInBrowser.poll(() => recorded.length).toBe(1);
    recorded.length = 0;
    await run(page, recorded);
  } finally {
    await context.close();
  }
};

test.skipIf(!chromiumAvailable)(
  "a recorded withdrawal stops analytics on the device although its answer was lost",
  () =>
    withAcceptedAnalytics(
      (route) => route.abort("connectionreset"),
      async (page) => {
        await accountSwitch(page).click();

        await expectInBrowser(deviceSwitch(page)).not.toBeChecked();
        await expectInBrowser(accountSwitch(page)).toBeEnabled();
        await expectInBrowser(accountSwitch(page)).not.toBeChecked();
      }
    )
);

test.skipIf(!chromiumAvailable)(
  "changing another cookie category while a withdrawal is saved grants nothing again",
  () => {
    const answered = Promise.withResolvers<void>();
    return withAcceptedAnalytics(
      async (route) => {
        await answered.promise;
        await route.fulfill({ json: { data: savedNow() } });
      },
      async (page, recorded) => {
        await accountSwitch(page).click();
        await marketingSwitch(page).click();
        await expectInBrowser(marketingSwitch(page)).toBeChecked();
        answered.resolve();

        await expectInBrowser(deviceSwitch(page)).not.toBeChecked();
        await expectInBrowser(accountSwitch(page)).toBeEnabled();
        await page.waitForLoadState("networkidle");
        await expectInBrowser(marketingSwitch(page)).toBeChecked();
        expect(recorded).toEqual([]);
      }
    );
  }
);
