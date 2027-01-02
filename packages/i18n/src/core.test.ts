import { describe, expect, test } from "bun:test";
import {
  parseAcceptLanguage,
  resolvePreferredLocale,
  toOpenGraphLocale,
} from "./core";

describe("parseAcceptLanguage", () => {
  test("sorts by q-value and ignores wildcard and invalid quality entries", () => {
    const parsed = parseAcceptLanguage(
      "fr-CA;q=0.7, en-US;q=0.9, zh-hant-hk;q=1, *;q=0.5, de;q=0, en;q=abc"
    );

    expect(parsed).toEqual([
      {
        localeToken: "zh-hant-hk",
        normalizedLocaleToken: "zh-Hant-HK",
        baseLanguage: "zh",
        quality: 1,
        order: 2,
      },
      {
        localeToken: "en-US",
        normalizedLocaleToken: "en-US",
        baseLanguage: "en",
        quality: 0.9,
        order: 1,
      },
      {
        localeToken: "fr-CA",
        normalizedLocaleToken: "fr-CA",
        baseLanguage: "fr",
        quality: 0.7,
        order: 0,
      },
    ]);
  });

  test("keeps original order when q-values are equal", () => {
    const parsed = parseAcceptLanguage("fr;q=0.8,en;q=0.8");

    expect(parsed.map((entry) => entry.normalizedLocaleToken)).toEqual([
      "fr",
      "en",
    ]);
  });

  test("handles empty, missing, wildcard, uppercase Q, whitespace, and malformed headers", () => {
    expect(parseAcceptLanguage("")).toEqual([]);
    expect(parseAcceptLanguage(null)).toEqual([]);
    expect(parseAcceptLanguage(undefined)).toEqual([]);
    expect(parseAcceptLanguage("*")).toEqual([]);
    expect(parseAcceptLanguage(",,, ;;; ;q=0.9")).toEqual([]);
    expect(
      parseAcceptLanguage(
        "en;Q=0, en;q=-0.5, en;q=, en;q=0.5foo, en;q=Infinity, en_GB, 123-en, en--GB"
      )
    ).toEqual([]);

    expect(
      parseAcceptLanguage("en-GB ; Q = 0.9, cs ; q = 0.7").map((entry) => ({
        tag: entry.normalizedLocaleToken,
        quality: entry.quality,
      }))
    ).toEqual([
      { tag: "en-GB", quality: 0.9 },
      { tag: "cs", quality: 0.7 },
    ]);

    expect(
      parseAcceptLanguage("i-klingon, x-private;q=0.8").map((entry) => ({
        tag: entry.normalizedLocaleToken,
        base: entry.baseLanguage,
        quality: entry.quality,
      }))
    ).toEqual([
      { tag: "i-klingon", base: "i", quality: 1 },
      { tag: "x-private", base: "x", quality: 0.8 },
    ]);
  });
});

describe("resolvePreferredLocale", () => {
  const locales = ["en", "en-US", "fr", "zh-Hant-HK"] as const;

  test("matches direct normalized locale tokens first", () => {
    const preferred = resolvePreferredLocale({
      headerValue: "zh-hant-hk, en;q=0.8",
      locales,
    });

    expect(preferred).toBe("zh-Hant-HK");
  });

  test("falls back to preferred language mapping using q-values", () => {
    const preferred = resolvePreferredLocale({
      headerValue: "de-DE;q=1, fr-CA;q=0.9, en-GB;q=0.95",
      locales,
      preferredLanguageToLocale: {
        en: "en-US",
        fr: "fr",
      },
    });

    expect(preferred).toBe("en-US");
  });

  test("matches regional and bare languages against supported regional locales by primary language", () => {
    const siteLocales = ["cs-CZ", "en-US"] as const;

    expect(
      resolvePreferredLocale({ headerValue: "en-GB", locales: siteLocales })
    ).toBe("en-US");
    expect(
      resolvePreferredLocale({ headerValue: "en", locales: siteLocales })
    ).toBe("en-US");
    expect(
      resolvePreferredLocale({ headerValue: "cs", locales: siteLocales })
    ).toBe("cs-CZ");
    expect(
      resolvePreferredLocale({
        headerValue: "de-AT, en-GB;q=0.8, cs;q=0.7",
        locales: siteLocales,
      })
    ).toBe("en-US");
    expect(
      resolvePreferredLocale({
        headerValue: "en-GB;q=0.5, cs;q=0.9",
        locales: siteLocales,
      })
    ).toBe("cs-CZ");
    expect(
      resolvePreferredLocale({
        headerValue: "en-GB;q=0, cs;q=0.5",
        locales: siteLocales,
      })
    ).toBe("cs-CZ");
    expect(
      resolvePreferredLocale({ headerValue: "sk", locales: siteLocales })
    ).toBeUndefined();
    expect(
      resolvePreferredLocale({ headerValue: "de-AT", locales: siteLocales })
    ).toBeUndefined();
    expect(
      resolvePreferredLocale({ headerValue: "*", locales: siteLocales })
    ).toBeUndefined();
    expect(
      resolvePreferredLocale({ headerValue: "", locales: siteLocales })
    ).toBeUndefined();
    expect(
      resolvePreferredLocale({ headerValue: undefined, locales: siteLocales })
    ).toBeUndefined();
  });

  test("returns undefined when no locale can be resolved", () => {
    const preferred = resolvePreferredLocale({
      headerValue: "de-DE, it-IT;q=0.8",
      locales,
    });

    expect(preferred).toBeUndefined();
  });
});

describe("toOpenGraphLocale", () => {
  test("joins language and territory with an underscore", () => {
    expect(toOpenGraphLocale("cs-CZ")).toBe("cs_CZ");
    expect(toOpenGraphLocale("en-US")).toBe("en_US");
  });

  test("normalizes the case of each subtag", () => {
    expect(toOpenGraphLocale("en-us")).toBe("en_US");
  });
});
