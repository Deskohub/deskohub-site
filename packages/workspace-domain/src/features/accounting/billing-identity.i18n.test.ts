import { describe, expect, test } from "bun:test";
import * as m from "@deskohub/i18n/paraglide/messages";
import { Result, Schema } from "effect";
import { invoiceBuyerSchema } from "./billing-identity.i18n";

const address = {
  line1: "Synthetic street 1",
  city: "Prague",
  postalCode: "100 00",
  country: "CZ",
};

const issueText = (input: typeof invoiceBuyerSchema.Encoded) => {
  const result = Schema.decodeUnknownResult(invoiceBuyerSchema)(input, {
    errors: "all",
  });
  return Result.isFailure(result) ? String(result.failure) : "";
};

describe("localized billing identity schemas", () => {
  test("report an unknown country with the app's message", () => {
    expect(
      issueText({
        kind: "person",
        legalName: "Synthetic Customer",
        address: { ...address, country: "XX" },
      })
    ).toContain(m.reservationBillingCountryInvalid());
  });

  test("report a missing legal name with the app's required message", () => {
    expect(issueText({ kind: "person", legalName: "", address })).toContain(
      m.reservationBillingFieldRequired()
    );
  });
});
