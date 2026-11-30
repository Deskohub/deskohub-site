import { describe, expect, test } from "bun:test";
import {
  billingIdentityIssueCodes,
  invoiceBuyerSchema,
} from "@deskohub/workspace-domain/features/accounting/billing-identity";
import { Result, Schema } from "effect";
import { toDotyposCustomerBillingDetails } from "./billing-identity";

const decodeBuyer = Schema.decodeUnknownSync(invoiceBuyerSchema);

const address = {
  line1: "Synthetic street 1",
  city: "Prague",
  postalCode: "100 00",
  country: "CZ",
};

const issueMessages = (input: typeof invoiceBuyerSchema.Encoded) => {
  const result = Schema.decodeUnknownResult(invoiceBuyerSchema)(input, {
    errors: "all",
  });
  return Result.isFailure(result) ? String(result.failure) : "";
};

describe("coded billing identity schemas", () => {
  test("report an unknown country with its structured code", () => {
    expect(
      issueMessages({
        kind: "person",
        legalName: "Synthetic Customer",
        address: { ...address, country: "XX" },
      })
    ).toContain(billingIdentityIssueCodes.country);
  });

  test("report a missing legal name with the required code", () => {
    expect(issueMessages({ kind: "person", legalName: "", address })).toContain(
      billingIdentityIssueCodes.required
    );
  });
});

describe("Dotypos customer billing details", () => {
  test("clear a person buyer's company fields and an absent second address line", () => {
    expect(
      toDotyposCustomerBillingDetails(
        decodeBuyer({
          kind: "person",
          legalName: "Synthetic Customer",
          address,
        })
      )
    ).toEqual({
      addressLine1: "Synthetic street 1",
      addressLine2: "",
      city: "Prague",
      zip: "100 00",
      country: "CZ",
      companyName: "",
      companyId: "",
      vatId: "",
    });
  });

  test("hold a business buyer's legal name, company and VAT ids", () => {
    expect(
      toDotyposCustomerBillingDetails(
        decodeBuyer({
          kind: "business",
          legalName: "Synthetic Company s.r.o.",
          companyId: "12345678",
          vatId: "CZ12345678",
          address: { ...address, line2: "Unit 2", country: "SK" },
        })
      )
    ).toEqual({
      addressLine1: "Synthetic street 1",
      addressLine2: "Unit 2",
      city: "Prague",
      zip: "100 00",
      country: "SK",
      companyName: "Synthetic Company s.r.o.",
      companyId: "12345678",
      vatId: "CZ12345678",
    });
  });

  test("clear an absent VAT id of a business buyer", () => {
    expect(
      toDotyposCustomerBillingDetails(
        decodeBuyer({
          kind: "business",
          legalName: "Synthetic Company s.r.o.",
          companyId: "12345678",
          address,
        })
      )
    ).toMatchObject({ companyId: "12345678", vatId: "" });
  });
});
