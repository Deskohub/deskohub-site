import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import * as m from "./paraglide/messages/_index.js";
import { baseLocale, locales } from "./paraglide/runtime.js";

const messagesDirectory = join(import.meta.dir, "paraglide", "messages");

// A locale whose catalog is missing, or lacks a message, compiles to the base
// locale's text for that message.
const readCatalog = (locale: string): Partial<Record<string, string>> => {
  const catalogPath = join(
    import.meta.dir,
    "..",
    "messages",
    "workspace",
    `${locale}.json`
  );
  return existsSync(catalogPath)
    ? JSON.parse(readFileSync(catalogPath, "utf8"))
    : {};
};

describe("Workspace customer message modules", () => {
  // One module per message cost about 1,000 modules in every cold Turbopack
  // compile; locale modules keep the catalog at one module per locale.
  test("compiles the catalog into one module per locale", () => {
    expect(readdirSync(messagesDirectory).toSorted()).toEqual(
      ["_index.js", ...locales.map((locale) => `${locale}.js`)].toSorted()
    );
  });

  // The base-locale fallback keeps a page working, but a customer would read
  // another language: every locale translates every message.
  test("translates every base-locale message in each locale's catalog", () => {
    const baseKeys = Object.keys(readCatalog(baseLocale)).toSorted();
    for (const locale of locales) {
      expect({
        locale,
        keys: Object.keys(readCatalog(locale)).toSorted(),
      }).toEqual({ locale, keys: baseKeys });
    }
  });

  test("renders each locale's catalog text, else the base locale's", () => {
    const baseText = readCatalog(baseLocale).accountHelpTitle;
    expect(baseText).toBeString();
    for (const locale of locales) {
      expect<string | undefined>(m.accountHelpTitle({}, { locale })).toBe(
        readCatalog(locale).accountHelpTitle ?? baseText
      );
    }
  });
});
