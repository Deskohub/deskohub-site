import { describe, expect, test } from "bun:test";
import { formatDisjunctiveList } from "./list-format";
import { supportedLocales } from "./locale-registry";

describe("formatDisjunctiveList", () => {
  test("handles empty and single-item lists without conjunction", () => {
    expect(formatDisjunctiveList([], "en-US")).toBe("");
    expect(formatDisjunctiveList(["4"], "en-US")).toBe("4");
    expect(formatDisjunctiveList(["4"], "cs-CZ")).toBe("4");
  });

  test("formats 2- and 3-item disjunctive lists for en-US and cs-CZ", () => {
    expect(formatDisjunctiveList(["2", "4"], "en-US")).toBe("2 or 4");
    expect(formatDisjunctiveList(["2", "4", "6"], "en-US")).toBe("2, 4, or 6");
    expect(formatDisjunctiveList(["2", "4"], "cs-CZ")).toBe("2 nebo 4");
    expect(formatDisjunctiveList(["2", "4", "6"], "cs-CZ")).toBe("2, 4 nebo 6");
  });

  test("Hermes fallback matches Intl.ListFormat across all supported locales", () => {
    const samples: ReadonlyArray<ReadonlyArray<string>> = [
      [],
      ["4"],
      ["2", "4"],
      ["2", "4", "6"],
    ];

    const expected = new Map<string, string>();
    for (const locale of supportedLocales) {
      const formatter = new Intl.ListFormat(locale, { type: "disjunction" });
      for (const sample of samples) {
        expected.set(`${locale}:${sample.join("|")}`, formatter.format(sample));
      }
    }

    const originalListFormat = Intl.ListFormat;
    try {
      Object.defineProperty(Intl, "ListFormat", {
        value: undefined,
        configurable: true,
        writable: true,
      });

      for (const locale of supportedLocales) {
        for (const sample of samples) {
          expect(formatDisjunctiveList(sample, locale)).toBe(
            expected.get(`${locale}:${sample.join("|")}`) ?? ""
          );
        }
      }
    } finally {
      Object.defineProperty(Intl, "ListFormat", {
        value: originalListFormat,
        configurable: true,
        writable: true,
      });
    }
  });
});
