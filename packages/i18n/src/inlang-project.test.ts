import { expect, test } from "bun:test";
import inlangSettings from "../project.inlang/settings.json" with {
  type: "json",
};
import { baseLocale, supportedLocales } from "./locale-registry";

// Paraglide compiles the customer catalog, and the database CHECKs and URL
// patterns read the same settings, from this project; it must serve exactly
// the locale registry's locales.
test("the customer Inlang project serves the locale registry's locales", () => {
  expect(inlangSettings.locales).toEqual([...supportedLocales]);
  expect(inlangSettings.baseLocale).toBe(baseLocale);
});
