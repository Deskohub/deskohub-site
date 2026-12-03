import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { type Browser, chromium, type Page } from "@playwright/test";
import { playwrightChromiumAvailable } from "@/shared/testing/playwright-browser";

const browserAvailable = await playwrightChromiumAvailable();
const fixtureOrigin = "http://component-fixture.test";

// The fixture bundle ships without the app stylesheet, so layout the
// interactions depend on comes from these plain class rules.
const fixtureStyles =
  ".fixture-stage{margin:100px 0 0 150px}.fixture-scroll-space{height:1000px}";

function fixtureFrame() {
  return `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width"><style>${fixtureStyles}</style><script>globalThis.process = { env: { NODE_ENV: "production" } }</script><div id="root"></div><script type="module" src="/fixture.js"></script>`;
}

type FixtureTest = (
  name: string,
  run: (page: Page) => Promise<void>,
  hasTouch?: boolean
) => void;

/**
 * Bundles a browser fixture module and runs each test against it in a fresh
 * Chromium context. Fixtures may use the `fixture-stage` and
 * `fixture-scroll-space` classes for layout.
 */
export function describeBrowserComponentFixture(
  name: string,
  fixtureEntrypoint: URL,
  defineTests: (fixtureTest: FixtureTest) => void
) {
  let browser: Browser;
  let script: string;

  const fixtureTest: FixtureTest = (testName, run, hasTouch = false) => {
    test.skipIf(!browserAvailable)(testName, async () => {
      const context = await browser.newContext({
        hasTouch,
        isMobile: hasTouch,
        viewport: { width: 600, height: 550 },
      });
      try {
        await context.route(`${fixtureOrigin}/`, (route) =>
          route.fulfill({ body: fixtureFrame(), contentType: "text/html" })
        );
        await context.route(`${fixtureOrigin}/fixture.js`, (route) =>
          route.fulfill({ body: script, contentType: "text/javascript" })
        );
        const page = await context.newPage();
        const pageErrors: Error[] = [];
        page.on("pageerror", (error) => pageErrors.push(error));
        await page.goto(`${fixtureOrigin}/`);
        await run(page);
        expect(pageErrors).toEqual([]);
      } finally {
        await context.close();
      }
    });
  };

  describe(name, () => {
    beforeAll(async () => {
      if (!browserAvailable) return;
      const build = await Bun.build({
        entrypoints: [fixtureEntrypoint.pathname],
        target: "browser",
        define: { "process.env.NODE_ENV": '"production"' },
      });
      const output = build.outputs[0];
      if (!output) throw new Error(`The ${name} fixture did not build.`);
      script = await output.text();
      browser = await chromium.launch();
    });

    afterAll(async () => {
      await browser?.close();
    });

    defineTests(fixtureTest);
  });
}
