import { BigDecimal, Result } from "effect";

/** Why typed text isn't an amount of money the field can take. */
export type MoneyEntryIssue =
  | { readonly kind: "empty" }
  | { readonly kind: "unreadable" }
  | {
      /** A lone comma or dot before three digits, as in "1,500". */
      readonly kind: "ambiguous";
      readonly thousands: BigDecimal.BigDecimal;
      readonly decimal: BigDecimal.BigDecimal;
    }
  | { readonly kind: "too-precise" }
  | {
      readonly kind: "below-minimum";
      readonly minimum: BigDecimal.BigDecimal;
    }
  | {
      readonly kind: "above-maximum";
      readonly maximum: BigDecimal.BigDecimal;
    };

export type MoneyEntryLimits = {
  /** The decimal places of the currency's minor unit. */
  readonly exponent: number;
  readonly minimum?: BigDecimal.BigDecimal;
  readonly maximum?: BigDecimal.BigDecimal;
};

// A sign, whole units either plain or in groups of three behind one repeated
// separator, and an optional fraction.
const entryPattern =
  /^(?<sign>[+-]?)(?<whole>[1-9]\d{0,2}(?<group>[ ,.])\d{3}(?:\k<group>\d{3})*|\d+)(?:(?<point>[,.])(?<fraction>\d+))?$/;

/**
 * Reads an amount in whole currency units as people write it: "1500,50",
 * "1 500.50", "1.500,50" or "1,500.50", with any kind of space.
 *
 * It never guesses. A lone comma or dot before exactly three digits, as in
 * "1,500", is thousands to one reader and decimals to another, so it is
 * refused with both amounts whatever the currency. Everything else it accepts
 * has one reading, and text it can't read in full is refused as a whole.
 */
export const readMoneyEntry = (
  text: string,
  { exponent, maximum, minimum }: MoneyEntryLimits
): Result.Result<BigDecimal.BigDecimal, MoneyEntryIssue> => {
  // `\s` covers the no-break and thin spaces that formatted amounts contain.
  const entry = text.trim().replace(/\s/g, " ").replace("\u2212", "-");
  if (entry === "") return Result.fail({ kind: "empty" });
  const parts = entryPattern.exec(entry)?.groups;
  if (!parts?.whole) return Result.fail({ kind: "unreadable" });

  const { fraction = "", group, point, sign = "", whole } = parts;
  if (group !== undefined && group === point) {
    return Result.fail({ kind: "unreadable" });
  }
  const groups = group === undefined ? [whole] : whole.split(group);
  const digits = BigInt(`${groups.join("")}${fraction}`);
  const unscaled = sign === "-" ? -digits : digits;
  if (groups.length === 2 && group !== " " && point === undefined) {
    return Result.fail({
      kind: "ambiguous",
      thousands: BigDecimal.make(unscaled, 0),
      decimal: BigDecimal.make(unscaled, 3),
    });
  }
  if (fraction.length > exponent) return Result.fail({ kind: "too-precise" });

  const amount = BigDecimal.make(unscaled, fraction.length);
  if (minimum && BigDecimal.isLessThan(amount, minimum)) {
    return Result.fail({ kind: "below-minimum", minimum });
  }
  if (maximum && BigDecimal.isGreaterThan(amount, maximum)) {
    return Result.fail({ kind: "above-maximum", maximum });
  }
  return Result.succeed(amount);
};
