import { expect, test } from "bun:test";
import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { BigDecimal } from "effect";
import { findMoneyEntryProblem } from "./money-entry-message";

const limits = {
  exponent: 2,
  minimum: BigDecimal.make(1n, 2),
  maximum: BigDecimal.make(150_049n, 2),
};

test("has no problem with an amount the field takes", () => {
  expect(findMoneyEntryProblem("1 500,49", limits, "cs-CZ")).toBeUndefined();
});

test("names both readings of an ambiguous amount in the operator's notation", () => {
  const english = findMoneyEntryProblem("1,250", limits, "en-US");
  expect(english).toContain("1,250.00");
  expect(english).toContain("1.25");
  expect(english).toContain("1250.");
  const czech = findMoneyEntryProblem("1,250", limits, "cs-CZ");
  expect(czech).toContain("1\u00a0250,00");
  expect(czech).toContain("1,25");
});

test.each(supportedLocales)("explains each refusal in %s", (locale) => {
  const problems = ["", "abc", "1\t500", "1,500", "0,555", "0", "9999"].map(
    (text) => findMoneyEntryProblem(text, limits, locale)
  );
  expect(problems.every((problem) => problem)).toBe(true);
  expect(new Set(problems).size).toBe(problems.length);
});

test("names the highest amount exactly", () => {
  expect(findMoneyEntryProblem("9999", limits, "en-US")).toContain("1,500.49");
});
