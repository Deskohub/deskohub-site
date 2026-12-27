import { expect, test } from "bun:test";
import { toPaymentRetryStart } from "./checkout-payment-retry.service";

test("a refused retry carries why, and an order that isn't found doesn't", () => {
  expect(
    toPaymentRetryStart({ state: "not_retryable", reason: "late_payment" })
  ).toEqual({ state: "refused", reason: "late_payment" });
  expect(toPaymentRetryStart({ state: "not_found" })).toEqual({
    state: "refused",
  });
});
