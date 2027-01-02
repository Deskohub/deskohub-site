import { expect, test } from "bun:test";
import { Schema } from "effect";
import { PassCheckoutResults } from "./passes-checkout";

test("carries whether a declined pass payment's page is still open", () => {
  const status = {
    status: "failed",
    orderId: "0198c1a2-61c4-7e64-83f3-b3b69dc0dac5",
    tier: "open-space",
    entryCount: 5,
    paymentPageOpen: true,
  } as const;
  const wire = Schema.encodeSync(PassCheckoutResults.purchaseStatus)(status);
  expect(
    Schema.decodeUnknownSync(PassCheckoutResults.purchaseStatus)(wire)
  ).toEqual(status);
});
