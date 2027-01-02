import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  type Browser,
  type BrowserContext,
  chromium,
  type Page,
  webkit,
} from "@playwright/test";
import { renderToString } from "react-dom/server";
import {
  playwrightBrowserInstalled,
  playwrightChromiumAvailable,
} from "@/shared/testing/playwright-browser";
import { EarlyEntryPage } from "./page-form.browser-harness";

const chromiumAvailable = await playwrightChromiumAvailable();
const origin = "http://page-form.test";
const fields = ["registered", "controlled", "local"] as const;

const serverHtml = `<!doctype html><meta charset="utf-8"><script>
  globalThis.process = { env: { NODE_ENV: "production" } };
  globalThis.fieldEvents = [];
  for (const type of ["input", "change", "click", "focusout", "compositionend"]) {
    addEventListener(type, () => fieldEvents.push(type), true);
  }
  // Even writing the text a field already shows can disturb an input method.
  const value = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value");
  Object.defineProperty(HTMLInputElement.prototype, "value", {
    ...value,
    set(text) {
      fieldEvents.push("write");
      value.set.call(this, text);
    },
  });
</script><div id="page-form-root">${renderToString(<EarlyEntryPage />)}</div><script src="/page-form.js" async></script>`;

let script = "";
beforeAll(async () => {
  if (!chromiumAvailable) return;
  const build = await Bun.build({
    entrypoints: [join(import.meta.dir, "page-form.browser-harness.tsx")],
    format: "iife",
    define: {
      "import.meta": "{}",
      "process.env.NODE_ENV": '"production"',
    },
    target: "browser",
  });
  const [output] = build.outputs;
  if (!output) throw new Error("The page form harness did not build.");
  script = await output.text();
});

/** Opens the server HTML; its scripts arrive when the test says so. */
const openEarlyPage = async (context: BrowserContext) => {
  const arrival = Promise.withResolvers<void>();
  await context.route(`${origin}/`, (route) =>
    route.fulfill({ body: serverHtml, contentType: "text/html" })
  );
  await context.route(`${origin}/page-form.js`, async (route) => {
    await arrival.promise;
    await route.fulfill({ body: script, contentType: "text/javascript" });
  });
  const page = await context.newPage();
  await page.goto(`${origin}/`, { waitUntil: "commit" });
  return {
    page,
    /** Lets the scripts run and returns the events and writes the fields got. */
    hydrate: async () => {
      await page.evaluate("fieldEvents.length = 0");
      arrival.resolve();
      await page.locator("main[data-ready=true]").waitFor();
      return page.evaluate<ReadonlyArray<string>>("fieldEvents");
    },
  };
};

const stateOf = (page: Page) => page.locator("output").allTextContents();

describe.each([
  { name: "Chromium", engine: chromium },
  { name: "WebKit", engine: webkit },
])("PageForm in $name", ({ engine }) => {
  let browser: Browser | undefined;
  let installed = false;

  beforeAll(async () => {
    // CI installs only Chromium.
    installed = chromiumAvailable && (await playwrightBrowserInstalled(engine));
    if (installed) browser = await engine.launch();
  });
  afterAll(async () => {
    await browser?.close();
  });

  test.each(fields)(
    "keeps the text and the caret of a %s field when the scripts arrive",
    async (name) => {
      if (!browser) return;
      const context = await browser.newContext();
      try {
        const { page, hydrate } = await openEarlyPage(context);
        const field = page.getByLabel(name);
        await field.pressSequentially("visitor");
        await page.keyboard.press("ArrowLeft");
        await page.keyboard.press("ArrowLeft");

        expect(await hydrate()).toEqual([]);
        await page.keyboard.type("X");

        expect(await field.inputValue()).toBe("visitXor");
        expect((await stateOf(page)).join()).toContain(`"${name}":"visitXor"`);
      } finally {
        await context.close();
      }
    }
  );

  test("leaves the page as it is when sent before the scripts arrive", async () => {
    if (!browser) return;
    const context = await browser.newContext();
    try {
      const { page, hydrate } = await openEarlyPage(context);
      const field = page.getByLabel("registered");
      await field.fill("visitor");
      await field.press("Enter");
      await hydrate();

      expect(page.url()).toBe(`${origin}/`);
      expect(await field.inputValue()).toBe("visitor");
    } finally {
      await context.close();
    }
  });
});

// Only Chromium lets a test drive an input method.
test.skipIf(!chromiumAvailable).each(fields)(
  "a word being composed in a %s field survives the scripts' arrival",
  async (name) => {
    const browser = await chromium.launch();
    try {
      const context = await browser.newContext();
      const { page, hydrate } = await openEarlyPage(context);
      const field = page.getByLabel(name);
      await field.focus();
      const input = await context.newCDPSession(page);
      await input.send("Input.imeSetComposition", {
        text: "test",
        selectionStart: 4,
        selectionEnd: 4,
      });

      expect(await hydrate()).toEqual([]);
      await input.send("Input.insertText", { text: "final" });

      // A composition that ended early would leave "testfinal".
      expect(await field.inputValue()).toBe("final");
      expect((await stateOf(page)).join()).toContain(`"${name}":"final"`);
    } finally {
      await browser.close();
    }
  }
);
