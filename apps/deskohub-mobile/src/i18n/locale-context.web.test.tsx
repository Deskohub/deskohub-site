import { afterEach, expect, mock, test } from "bun:test";
import { clientRoot } from "../testing/client-root";
import type { AppLocale } from "./app-locale";

// The web's catalogs, each arriving when the test lets it.
const downloads = new Map<string, () => void>();
mock.module("../platform/load-chunk", () => ({
  loadChunk: async (importChunk: () => Promise<unknown>) => {
    const { locale, catalog } = await importChunk().then((module) => ({
      locale: (
        module as { account_language_intro: () => string }
      ).account_language_intro(),
      catalog: module,
    }));
    await new Promise<void>((resolve) => downloads.set(locale, resolve));
    return catalog;
  },
}));
const webCatalogs = await import("./message-catalogs.web");
mock.module("./message-catalogs", () => webCatalogs);

const { act } = await import("react");
const { AppLocaleProvider, useAppLocale } = await import("./locale-context");
const { m } = await import("./messages");
const { m: compiledMessages } = await import("./paraglide/messages.js");

const { render, container } = clientRoot();

const introIn = (locale: AppLocale) =>
  compiledMessages.account_language_intro({}, { locale });

function Intro() {
  const locale = useAppLocale();
  return <p>{m.account_language_intro({}, { locale })}</p>;
}

const show = (locale: AppLocale) =>
  render(
    <AppLocaleProvider locale={locale}>
      <Intro />
    </AppLocaleProvider>
  );

const arrive = (locale: AppLocale) =>
  act(async () => {
    await Bun.sleep(0);
    downloads.get(introIn(locale))?.();
    await Bun.sleep(0);
  });

afterEach(() => {
  expect(webCatalogs.isCatalogLoaded("hi-IN")).toBe(false);
});

test("shows nothing until the first locale's messages load, then keeps it until the next one's do", async () => {
  await show("en-US");
  expect(container().textContent).toBe("");
  await arrive("en-US");
  expect(container().textContent).toBe(introIn("en-US"));

  await show("cs-CZ");
  expect(container().textContent).toBe(introIn("en-US"));
  await arrive("cs-CZ");
  expect(container().textContent).toBe(introIn("cs-CZ"));

  // Loaded once, so going back is immediate.
  await show("en-US");
  expect(container().textContent).toBe(introIn("en-US"));
});

test("a locale read before it loads shows a loaded one and starts loading", async () => {
  expect(m.account_language_intro({}, { locale: "de-DE" })).toBe(
    introIn("en-US")
  );
  await arrive("de-DE");
  expect(m.account_language_intro({}, { locale: "de-DE" })).toBe(
    introIn("de-DE")
  );
});
