import {
  expect,
  type Page,
  type PlaywrightWorkerOptions,
  test,
} from "@playwright/test";
import { watchPageDiagnostics } from "../page-diagnostics";
import { enablePreviewAccess } from "../preview-access";
import { workspaceE2ETimeouts } from "../timeouts";
import { pickCoworkCalendarDate } from "./temporal-runtime-calendar";

// The `<head>` loader requests this only where Temporal is missing or
// incomplete; see shared/polyfills/temporal-runtime.ts.
const polyfillPathname = "/polyfills/temporal.js";
const coworkPath = "/en-US/reservation/cowork";

test.beforeEach(async ({ baseURL, context }) => {
  await enablePreviewAccess(context, baseURL);
});

/** Records polyfill requests, held back so the app's scripts arrive first. */
async function watchPolyfill(page: Page) {
  const requests: string[] = [];
  await page.route(
    (url) => url.pathname === polyfillPathname,
    async (route) => {
      requests.push(route.request().url());
      await new Promise((resolve) =>
        setTimeout(resolve, workspaceE2ETimeouts.temporalPolyfillResponseDelay)
      );
      await route.continue();
    }
  );
  return requests;
}

/**
 * Opens the cowork form and picks a day from its calendar, which runs the
 * form's Temporal date logic in the browser. Fails on any Temporal error the
 * page throws. If the form never hydrates, the failure names the page's
 * errors, how its polyfill and app script requests ended, and whether
 * Temporal and the Next.js runtime are there.
 */
async function pickCoworkDate(
  page: Page,
  browserName: PlaywrightWorkerOptions["browserName"]
) {
  const diagnostics = watchPageDiagnostics(page, {
    "Temporal polyfill": (url) => url.pathname === polyfillPathname,
    "App scripts": (url, resourceType) =>
      resourceType === "script" && url.pathname.startsWith("/_next/static/"),
  });

  await page.goto(coworkPath);
  await pickCoworkCalendarDate(page, {
    browserName,
    onHydrationError: async (error) =>
      new Error(
        `The cowork form never hydrated: ${error instanceof Error ? error.message : String(error)}\n${await diagnostics.describe(["Temporal"])}`,
        { cause: error }
      ),
  });

  expect(
    diagnostics.pageErrors().filter((error) => error.includes("Temporal"))
  ).toEqual([]);
}

/** Whether the page's Temporal is the polyfill rather than the browser's own. */
const usesPolyfill = (page: Page) =>
  page.evaluate(
    () =>
      !Function.prototype.toString
        .call(Temporal.Now.instant)
        .includes("[native code]")
  );

test("serves the reservation form with this browser's Temporal", async ({
  browserName,
  page,
}) => {
  const polyfillRequests = await watchPolyfill(page);

  await pickCoworkDate(page, browserName);

  // Chromium ships a complete Temporal, so it downloads nothing.
  if (browserName === "chromium") {
    expect(polyfillRequests).toEqual([]);
    expect(await usesPolyfill(page)).toBe(false);
  } else {
    expect(polyfillRequests.length).toBe(Number(await usesPolyfill(page)));
  }
});

const forcedCases = [
  {
    name: "missing",
    removeTemporal: () => {
      Reflect.deleteProperty(globalThis, "Temporal");
    },
  },
  {
    name: "incomplete",
    removeTemporal: () => {
      const partial = { ...globalThis.Temporal };
      Reflect.deleteProperty(partial, "PlainYearMonth");
      Object.defineProperty(globalThis, "Temporal", {
        configurable: true,
        writable: true,
        value: partial,
      });
    },
  },
] as const;

for (const { name, removeTemporal } of forcedCases) {
  test(`loads the polyfill before the app where Temporal is ${name}`, async ({
    browserName,
    page,
  }) => {
    await page.addInitScript(removeTemporal);
    const polyfillRequests = await watchPolyfill(page);

    await pickCoworkDate(page, browserName);

    expect(polyfillRequests).toHaveLength(1);
    expect(await usesPolyfill(page)).toBe(true);
  });
}
