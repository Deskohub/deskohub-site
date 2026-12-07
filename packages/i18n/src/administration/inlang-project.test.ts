import { expect, test } from "bun:test";
import inlangSettings from "../../administration/project.inlang/settings.json" with {
  type: "json",
};
import { baseLocale, supportedLocales } from "../locale-registry";

// Paraglide compiles the administration catalog from this project; it must
// serve exactly the locale registry's locales.
test("the administration Inlang project serves the locale registry's locales", () => {
  expect(inlangSettings.locales).toEqual([...supportedLocales]);
  expect(inlangSettings.baseLocale).toBe(baseLocale);
});
