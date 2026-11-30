import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { toManualInvoiceProvenance } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { Schema } from "effect";

describe("manual invoice provenance", () => {
  test("records the issuing source and administrator email", () => {
    const email = testEmailAddress("manual-invoice-provenance");
    expect(
      toManualInvoiceProvenance({
        source: "dhw-cli",
        administrator: {
          accountId: Schema.decodeSync(customerAccountIdSchema)("synthetic"),
          email,
        },
      })
    ).toEqual({ source: "dhw-cli", actor: email });
  });
});
