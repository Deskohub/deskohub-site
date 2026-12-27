import { describe, expect, test } from "bun:test";
import type { CustomerProfile } from "@/features/account/contracts";
import { holdsProfileSave } from "./profile-save-check";

const stored: CustomerProfile = {
  firstName: "Alexa",
  lastName: null,
  phone: "+420777123456",
  billing: null,
};
const noBilling = {
  addressLine1: null,
  addressLine2: null,
  city: null,
  zip: null,
  country: null,
  companyName: null,
  companyId: null,
  vatId: null,
};
const holds = (input: Omit<Parameters<typeof holdsProfileSave>[0], "locale">) =>
  holdsProfileSave({ ...input, locale: "cs-CZ" });

describe("holdsProfileSave", () => {
  test.each([
    ["surrounding spaces", { firstName: " Alexa ", phone: "+420777123456" }],
    ["a phone as typed", { firstName: "Alexa", phone: "777 123 456" }],
    [
      "personal billing left empty",
      {
        firstName: "Alexa",
        lastName: "",
        phone: "+420777123456",
        billing: { kind: "personal" as const, city: " " },
      },
    ],
  ])("compares what would be stored, given %s", (_name, sent) => {
    expect(holds({ sent, before: undefined, now: stored })).toBe(true);
  });

  test("ignores a field the save left alone and another device changed", () => {
    const sent = { firstName: "Alexandra", phone: "+420777123456" };
    const now = { ...stored, firstName: "Alexandra", phone: "+420601111222" };

    expect(holds({ sent, before: stored, now })).toBe(true);
    expect(holds({ sent, before: undefined, now })).toBe(false);
  });

  test("misses a changed billing field and a cleared one still stored", () => {
    const now = {
      ...stored,
      billing: { ...noBilling, kind: "business" as const, companyName: "Old" },
    };
    const sent = { firstName: "Alexa", phone: "+420777123456" };

    expect(holds({ sent, before: now, now })).toBe(false);
    expect(
      holds({
        sent: { ...sent, billing: { kind: "business", companyName: "New" } },
        before: now,
        now,
      })
    ).toBe(false);
  });

  test("matches every field when the save changed none", () => {
    const sent = { firstName: "Alexa", phone: "+420777123456" };

    expect(holds({ sent, before: stored, now: stored })).toBe(true);
    expect(
      holds({ sent, before: stored, now: { ...stored, firstName: "Sam" } })
    ).toBe(false);
  });
});
