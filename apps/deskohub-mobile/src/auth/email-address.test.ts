import { describe, expect, test } from "bun:test";
import { EMAIL_TEST_DOMAIN, testEmailAddress } from "@deskohub/test-email";
import { isEmailAddress } from "./email-address";

describe("isEmailAddress", () => {
  test("accepts an address with a local part and a dotted domain", () => {
    expect(isEmailAddress(testEmailAddress("customer"))).toBe(true);
  });

  test("refuses a value without that shape", () => {
    for (const value of [
      "",
      "customer",
      ["customer", "deskohub"].join("@"),
      testEmailAddress("a b"),
      ["", EMAIL_TEST_DOMAIN].join("@"),
    ]) {
      expect(isEmailAddress(value)).toBe(false);
    }
  });

  test("refuses addresses the Workspace refuses", () => {
    for (const value of [
      testEmailAddress("a..b"),
      testEmailAddress(".customer"),
      testEmailAddress("customer."),
      ["customer", "example.c"].join("@"),
      ["customer", "exam_ple.com"].join("@"),
      ["customer", "-example.com"].join("@"),
      ["customer", "example.com."].join("@"),
    ]) {
      expect([value, isEmailAddress(value)]).toEqual([value, false]);
    }
  });

  test("accepts unusual addresses the Workspace accepts", () => {
    for (const value of [
      testEmailAddress("first.last+tag"),
      testEmailAddress("o'brien"),
      testEmailAddress("jiří"),
      ["customer", "příklad.cz"].join("@"),
    ]) {
      expect([value, isEmailAddress(value)]).toEqual([value, true]);
    }
  });

  test("refuses a part or an address longer than the Workspace takes", () => {
    expect(isEmailAddress(testEmailAddress("a".repeat(64)))).toBe(true);
    expect(isEmailAddress(testEmailAddress("a".repeat(65)))).toBe(false);
    const domain = `${["b", "c", "d", "e"].map((part) => part.repeat(60)).join(".")}.cz`;
    const longest = 254 - domain.length - 1;
    expect(isEmailAddress(["a".repeat(longest), domain].join("@"))).toBe(true);
    expect(isEmailAddress(["a".repeat(longest + 1), domain].join("@"))).toBe(
      false
    );
  });
});
