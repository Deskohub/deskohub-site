import { expect, test } from "bun:test";
import * as AdminApi from "@deskohub/workspace-admin-api";
import { Schema } from "effect";
import {
  AdminDiscountMutation,
  AdminDiscountMutationResult,
} from "./admin-discounts";

const decode = <Value>(schema: Schema.Decoder<unknown>, value: Value) => {
  const result = Schema.decodeUnknownOption(schema)(value);
  return result._tag === "Some" ? { ok: result.value } : "rejected";
};

const discountId = "01900000-0000-7000-8000-000000000001";
const discount = {
  labels: { "cs-CZ": " Sleva ", "en-US": "Discount" },
  adjustment: { kind: "percentage", basisPoints: 1000 },
  products: [{ kind: "cowork", tier: "open-space" }, { kind: "office" }],
};
const code = {
  code: "SUMMER25",
  enabled: true,
  validFrom: "2026-06-01T00:00:00Z",
  validUntil: "2026-09-01T00:00:00Z",
  maxUses: 10,
  serviceDateFrom: "2026-06-01",
  serviceDateUntil: "2026-08-31",
};
const voucher = {
  code: "GIFT500",
  enabled: true,
  validFrom: null,
  validUntil: null,
  credit: { value: 50_000, exponent: 2, currency: "CZK" },
};

const mutations = [
  { kind: "create-discount", discount },
  { kind: "create-discount", discount: { ...discount, products: [] } },
  {
    kind: "create-discount",
    discount: {
      ...discount,
      adjustment: {
        kind: "fixed",
        amount: { value: 100, exponent: 2, currency: "USD" },
      },
    },
  },
  { kind: "update-discount", discount: { ...discount, id: discountId } },
  { kind: "update-discount", discount: { ...discount, id: "not-a-uuid" } },
  { kind: "delete-discount", id: discountId },
  { kind: "create-code", code, discount: { kind: "existing", discountId } },
  { kind: "create-code", code, discount: { kind: "new", discount } },
  {
    kind: "create-code",
    code: { ...code, serviceDateUntil: "2026-05-01" },
    discount: { kind: "existing", discountId },
  },
  {
    kind: "create-code",
    code: { ...code, serviceDateFrom: undefined },
    discount: { kind: "existing", discountId },
  },
  {
    kind: "create-code",
    code: { ...code, validUntil: "2026-05-01T00:00:00Z" },
    discount: { kind: "existing", discountId },
  },
  {
    kind: "create-code",
    code: { ...code, code: "lower" },
    discount: { kind: "existing", discountId },
  },
  {
    kind: "create-customer-code",
    customerId: "c-1",
    code,
    discount: { kind: "existing", discountId },
  },
  { kind: "update-code", code: { ...code, id: "code-1", discountId } },
  { kind: "delete-code", id: "code-1" },
  { kind: "add-code-customer", codeId: "code-1", customerId: "c-1" },
  { kind: "remove-code-customer", codeId: "code-1", customerId: "" },
  { kind: "make-code-unrestricted", codeId: "code-1" },
  { kind: "create-voucher", voucher },
  {
    kind: "create-voucher",
    voucher: { ...voucher, credit: { ...voucher.credit, value: 1.5 } },
  },
  {
    kind: "create-customer-voucher",
    voucher: { ...voucher, customerId: "c-1" },
  },
  { kind: "update-voucher", voucher: { ...voucher, id: "voucher-1" } },
  { kind: "delete-voucher", id: "voucher-1" },
  { kind: "add-voucher-customer", voucherId: "voucher-1", customerId: "c-1" },
  {
    kind: "remove-voucher-customer",
    voucherId: "voucher-1",
    customerId: "c-1",
  },
  { kind: "make-voucher-unrestricted", voucherId: "voucher-1" },
  {
    kind: "set-customer-discount-group",
    customerId: "c-1",
    discountGroupId: "g-1",
  },
  {
    kind: "set-customer-discount-group",
    customerId: "c-1",
    discountGroupId: null,
  },
  { kind: "unknown-kind" },
];

test("mirrors the admin API's discount mutations outside pass targets", () => {
  for (const mutation of mutations) {
    expect(decode(AdminDiscountMutation, mutation)).toEqual(
      decode(AdminApi.AdministrationDiscountMutation, mutation)
    );
  }
});

test("mirrors the admin API's discount mutation result", () => {
  for (const { fields } of AdminApi.AdministrationDiscountMutation.members) {
    const kind = fields.kind.literal;
    for (const result of [
      { kind, createdDiscountId: discountId, createdCodeId: "code-1" },
      {
        kind,
        createdDiscountId: null,
        createdCodeId: null,
        createdVoucherId: "v-1",
      },
      { kind, createdDiscountId: "not-a-uuid", createdCodeId: null },
    ]) {
      expect(decode(AdminDiscountMutationResult, result)).toEqual(
        decode(AdminApi.AdministrationDiscountMutationResult, result)
      );
    }
  }
  expect(
    decode(AdminDiscountMutationResult, {
      kind: "unknown-kind",
      createdDiscountId: null,
      createdCodeId: null,
    })
  ).toBe("rejected");
});
