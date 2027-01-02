import { describe, expect, test } from "bun:test";
import { BigDecimal, Option, Result } from "effect";
import { moneyFromBigDecimal, toPlainDecimalString } from "./money";
import { type MoneyEntryLimits, readMoneyEntry } from "./money-entry";

const decimal = BigDecimal.fromStringUnsafe;
const czk = { currency: "CZK", exponent: 2 };

/** The amount as plain text, or the kind of issue that refuses the entry. */
const read = (text: string, limits: MoneyEntryLimits = { exponent: 2 }) =>
  Result.match(readMoneyEntry(text, limits), {
    onFailure: (issue) => issue.kind,
    onSuccess: toPlainDecimalString,
  });

const minorUnits = (text: string) =>
  Option.getOrThrow(
    moneyFromBigDecimal(
      Result.getOrThrow(readMoneyEntry(text, { exponent: 2 })),
      czk
    )
  ).value;

describe("readMoneyEntry", () => {
  test.each([
    ["1500", 150_000],
    ["1500,5", 150_050],
    ["1500.5", 150_050],
    ["1500,50", 150_050],
    ["1500.50", 150_050],
    ["1 500", 150_000],
    ["1 500,50", 150_050],
    ["1 500.50", 150_050],
    ["1\u00a0500,50", 150_050],
    ["1\u202f500,50", 150_050],
    ["1\u00a0500\u202f000", 150_000_000],
    ["1500,50\t", 150_050],
    ["1 500\r\n", 150_000],
    ["1.500,00", 150_000],
    ["1,500.00", 150_000],
    ["1,500.5", 150_050],
    ["1.500.000", 150_000_000],
    ["1,500,000", 150_000_000],
    ["1 500 000,01", 150_000_001],
    ["12.345.678,90", 1_234_567_890],
    ["  100\u00a0", 10_000],
    ["0,05", 5],
    ["0.29", 29],
    ["1,15", 115],
    ["-1 500,50", -150_050],
    ["\u22121500", -150_000],
    ["+5", 500],
    ["21474836,47", 2_147_483_647],
    ["90071992547409,91", Number.MAX_SAFE_INTEGER],
  ])("reads %p as %p minor units", (text, value) => {
    expect(minorUnits(text)).toBe(value);
  });

  test.each(["1,500", "1.500", "12,345", "999.999", "-1,500", "1,000"])(
    "refuses %p, which could mean thousands or decimals",
    (text) => {
      expect(read(text)).toBe("ambiguous");
      // The currency doesn't say which of the two the person meant.
      expect(read(text, { exponent: 0 })).toBe("ambiguous");
      expect(read(text, { exponent: 3 })).toBe("ambiguous");
    }
  );

  test("names both amounts an ambiguous entry could mean", () => {
    const issue = Result.match(readMoneyEntry("1,250", { exponent: 2 }), {
      onFailure: (failure) => failure,
      onSuccess: () => undefined,
    });
    expect(
      issue?.kind === "ambiguous" && [
        toPlainDecimalString(issue.thousands),
        toPlainDecimalString(issue.decimal),
      ]
    ).toEqual(["1250", "1.250"]);
  });

  test.each(["", "   ", "\u00a0"])("finds no amount in %p", (text) => {
    expect(read(text)).toBe("empty");
  });

  test.each([
    "1\t500",
    "1\n500",
    "1\r\n500",
    "1\v500",
    "1\f500",
    "1\u0085500",
    "1\u2028500",
    "1\u2029500",
    "1 500\t2 000",
    "1\t500\t000,50",
  ])("refuses %p, which holds more than one value", (text) => {
    expect(read(text)).toBe("several-values");
  });

  test.each([
    "abc",
    "12abc",
    "1e5",
    "0x10",
    "NaN",
    "Infinity",
    "-",
    ",",
    "1,",
    ".5",
    "1,,5",
    "15 00",
    "1 50",
    "1 5000",
    "1500 000",
    "1,500,00",
    "1.500.00",
    "1,50,000",
    "1 500.000,50",
    "1.500 000",
    "1,500.000,50",
    "--5",
    "1  500",
    "1\u2009500",
    "1\u2003500",
    "1\u2007500",
    "1\u200b500",
    "1_500",
    "1'500",
  ])("refuses %p instead of reading a part of it", (text) => {
    expect(read(text)).toBe("unreadable");
  });

  test.each([
    ["1,555", 2, "ambiguous"],
    ["0,555", 2, "too-precise"],
    ["1500,500", 2, "too-precise"],
    ["1,500.505", 2, "too-precise"],
    ["1.5000", 2, "too-precise"],
    ["1,5", 0, "too-precise"],
    ["1500", 0, "1500"],
    ["0,555", 3, "0.555"],
  ])("reads %p with %p decimal places as %p", (text, exponent, expected) => {
    expect(read(text, { exponent })).toBe(expected);
  });

  test("keeps amounts beyond number precision exact", () => {
    expect(read("900719925474099312345678,02")).toBe(
      "900719925474099312345678.02"
    );
  });

  test("holds the amount to the limits, both included", () => {
    const limits = {
      exponent: 2,
      minimum: decimal("0.01"),
      maximum: decimal("1500.49"),
    };
    expect(read("0", limits)).toBe("below-minimum");
    expect(read("-5", limits)).toBe("below-minimum");
    expect(read("0,01", limits)).toBe("0.01");
    expect(read("1 500,49", limits)).toBe("1500.49");
    expect(read("1 500,50", limits)).toBe("above-maximum");
    expect(read("9999", limits)).toBe("above-maximum");
  });
});

describe("moneyFromBigDecimal", () => {
  test("gives no money for a fraction of a minor unit or an unsafe amount", () => {
    expect(moneyFromBigDecimal(decimal("1.005"), czk)).toEqual(Option.none());
    expect(moneyFromBigDecimal(decimal("90071992547409.92"), czk)).toEqual(
      Option.none()
    );
  });

  test("ignores zeros beyond the minor unit", () => {
    expect(moneyFromBigDecimal(decimal("1.5000"), czk)).toEqual(
      Option.some({ value: 150, exponent: 2, currency: "CZK" })
    );
  });
});
