import { afterEach, expect, mock, test } from "bun:test";

mock.module("./launch-locale", () => ({ readLaunchLocale: () => "en-US" }));

const { launchCatalogLocales } = await import("./launch-catalog-locales.web");

const withCookie = (cookie: string) =>
  Object.assign(globalThis, { document: { cookie } });

afterEach(() => {
  Reflect.deleteProperty(globalThis, "document");
});

test("a launch loads the locale it shows and the one the site last showed", () => {
  withCookie("cc_cookie=%7B%7D; PARAGLIDE_LOCALE=cs-CZ");
  expect(launchCatalogLocales()).toEqual(["en-US", "cs-CZ"]);
});

test.each(["", "PARAGLIDE_LOCALE=en-US", "PARAGLIDE_LOCALE=fr-FR"])(
  "with the cookies %p a launch loads only the locale it shows",
  (cookie) => {
    withCookie(cookie);
    expect(launchCatalogLocales()).toEqual(["en-US"]);
  }
);
