import { describe, expect, test } from "bun:test";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { getSavedCardCustomerReference } from "./saved-card-customer-reference";

describe("getSavedCardCustomerReference", () => {
  const accountId = customerAccountIdSchema.make(
    "0198c0de-0000-7000-8000-000000000001"
  );

  test("is the same for the same account", () => {
    expect(getSavedCardCustomerReference(accountId)).toBe(
      getSavedCardCustomerReference(accountId)
    );
  });

  test("differs between accounts", () => {
    const other = customerAccountIdSchema.make(
      "0198c0de-0000-7000-8000-000000000002"
    );
    expect(getSavedCardCustomerReference(accountId)).not.toBe(
      getSavedCardCustomerReference(other)
    );
  });

  test("uses the 27-character reference accepted by Nexi hosted verification", () => {
    const reference = getSavedCardCustomerReference(accountId);
    expect(reference).toMatch(/^dh[0-9a-f]{25}$/);
    expect(reference).not.toContain(accountId);
  });
});
