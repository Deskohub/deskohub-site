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
} from "@playwright/test";
import { m } from "@/features/i18n";
import { browserModuleStubPlugin } from "@/shared/testing/browser-module-stubs.test-utils";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";

const harnessOrigin = "http://analytics-preference.test";
const locale = "en-US" as const;

// The session check, the consent library and every consent component run as
// they do on the site; only the Server Actions are stubs. A save answers for
// the account the server has signed in.
const moduleStubs: Readonly<Record<string, string>> = {
  "next/navigation": `
    export const useParams = () => ({ locale: "en-US" });
    export const usePathname = () => "/en-US/account/legal";
    export const useRouter = () => ({});
    export const useSearchParams = () => new URLSearchParams();
    export const unstable_rethrow = () => undefined;
  `,
  "@/features/legal/actions": `
    export const saveAccountAnalyticsPreference = async () => ({
      data: { accountId: "account-a", decidedAt: new Date().toISOString() },
    });
    export const recordDeviceAnalyticsConsent = async () => ({ data: null });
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
