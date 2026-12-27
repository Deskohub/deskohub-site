import { describe, expect, test } from "bun:test";
import {
  accountPhoneRegion,
  type CustomerProfile,
} from "@deskohub/workspace-customer-api";
import { sampleProfile } from "../../customer-api/testing/sample-fixtures";
import {
  emptyProfileDraft,
  type ProfileDraft,
  profileDraftOf,
} from "./profile-draft";
import { holdsDraft } from "./profile-save-check";

const czech = accountPhoneRegion(null);
const german = accountPhoneRegion("de-DE");

/** Whether `stored` holds its own draft with `change` typed over it. */
const holds = (
  stored: CustomerProfile,
  change: Partial<ProfileDraft>,
  phoneRegion = czech
) =>
  holdsDraft(
    stored,
    { ...profileDraftOf(stored, phoneRegion, "CZ"), ...change },
    phoneRegion
  );

const withPhone = (phone: string) => ({ ...sampleProfile, phone });
const withoutBilling: CustomerProfile = { ...sampleProfile, billing: null };

describe("whether a profile holds a draft", () => {
  test("compares by value", () => {
    expect(holds(sampleProfile, {})).toBe(true);
    expect(holds(sampleProfile, { zip: "111 11" })).toBe(false);
    expect(holds(sampleProfile, { lastName: "" })).toBe(false);
  });

  test("space around a value isn't stored", () => {
    expect(
      holds(sampleProfile, { firstName: ` ${sampleProfile.firstName} ` })
    ).toBe(true);
    expect(holds(withoutBilling, { lastName: "Sample " })).toBe(true);
  });

  test("a phone counts as the number the Workspace stores for it", () => {
    const stored = withPhone("+420600000000");
    for (const phone of ["600000000", "600 000 000", "+420 600 000 000 "])
      expect(holds(stored, { phone })).toBe(true);
    for (const phone of ["600 000 001", ""])
      expect(holds(stored, { phone })).toBe(false);
  });

  test("reads a national number in the phone region", () => {
    const stored = withPhone("+4915123456789");
    expect(holds(stored, { phone: "0151 23456789" }, german)).toBe(true);
    expect(holds(stored, { phone: "0151 23456789" }, czech)).toBe(false);
  });

  test("a phone without a number compares as entered", () => {
    expect(holds(withPhone("legacy"), {})).toBe(true);
    expect(holds(withPhone("legacy"), { phone: "other" })).toBe(false);
  });

  test("personal billing without a value is no billing", () => {
    const empty = { ...emptyProfileDraft, firstName: "Jordan" };
    const stored: CustomerProfile = {
      firstName: "Jordan",
      lastName: null,
      phone: null,
      billing: null,
    };
    const personal: ProfileDraft = { ...empty, billingKind: "personal" };
    expect(holdsDraft(stored, personal, czech)).toBe(true);
    expect(holdsDraft(stored, { ...personal, city: "Brno" }, czech)).toBe(
      false
    );
  });

  test("a business choice is a change before its company is typed", () => {
    expect(
      holds(withoutBilling, { billingKind: "business", country: "" })
    ).toBe(false);
  });

  test("text a billing choice hides isn't compared", () => {
    expect(holds(withoutBilling, { city: "Brno" })).toBe(true);
    expect(holds(sampleProfile, { billingKind: "none" })).toBe(false);
  });
});
