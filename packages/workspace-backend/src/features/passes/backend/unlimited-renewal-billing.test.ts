import { expect, test } from "bun:test";
import {
  defaultReservationBillingSelection,
  reservationBillingSelectionSchema,
} from "@deskohub/workspace-domain/features/accounting/reservation-billing-selection";
import { Schema } from "effect";
import { renewalBilling } from "./unlimited-renewal-billing";

const profile = {
  kind: "business",
  companyName: "Synthetic Company",
  companyId: "12345679",
  vatId: null,
  addressLine1: "New Street 1",
  addressLine2: null,
  city: "Praha",
  country: "CZ",
  zip: "18000",
} as const;
const previous = Schema.decodeUnknownSync(reservationBillingSelectionSchema)({
  purpose: "business",
  invoice: "required",
  buyer: {
    kind: "business",
    legalName: "Old Company",
    companyId: "12345679",
    address: {
      line1: "Old Street 1",
      city: "Praha",
      postalCode: "18000",
      country: "CZ",
    },
  },
});
test("takes a new business invoice snapshot without changing the prior purchase", () => {
  expect(renewalBilling(previous, profile)).toMatchObject({
    buyer: {
      legalName: profile.companyName,
      address: { line1: profile.addressLine1 },
    },
  });
  expect(previous).toMatchObject({ buyer: { legalName: "Old Company" } });
});
test("does not charge against missing, incomplete or incompatible invoice details", () => {
  for (const billing of [
    null,
    { ...profile, kind: "personal" as const },
    { ...profile, companyName: null },
    { ...profile, city: null },
  ]) {
    expect(renewalBilling(previous, billing)).toBeUndefined();
  }
});
test("a newly stored company does not opt a personal buyer into invoicing", () => {
  expect(renewalBilling(defaultReservationBillingSelection, profile)).toEqual(
    defaultReservationBillingSelection
  );
});
