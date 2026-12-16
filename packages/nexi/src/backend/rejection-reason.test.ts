import { expect, test } from "bun:test";
import { nexiRejectionReason } from "./rejection-reason";

test.each([
  ["order.customerId is not valid", "invalid.order.customerId"],
  ["Invalid contractid", "invalid.contractId"],
  ["Invalid requested currency", "invalid.currency"],
  ["captureType is not allowed", "not-allowed.captureType"],
  [
    "Invalid paymentSession.recurrence.contractId: private-value",
    "invalid.paymentSession.recurrence.contractId",
  ],
  [
    "Missing order.customerInfo.cardHolderEmail",
    "required.order.customerInfo.cardHolderEmail",
  ],
  [
    "paymentSession.resultUrl: https://private.test",
    "rejected.paymentSession.resultUrl",
  ],
  ["Invalid merchant URL", "invalid.merchant-url"],
  ["OneClick not enabled for terminal", "disabled.one-click"],
  ["Card verification not supported", "unsupported.card-verification"],
  ["Recurring payment not allowed", "not-allowed.recurring"],
  ["Invalid terminal settings", "invalid.terminal"],
  ["Invalid merchant configuration", "invalid.merchant"],
  ["order.privateField is not valid", "invalid"],
  ["order.customerId123 is not valid", "invalid"],
  ["private-data-marker", undefined],
  [undefined, undefined],
] as const)(
  "classifies %p without copying its values",
  (description, expected) => {
    expect(nexiRejectionReason(description)).toBe(expected);
  }
);
