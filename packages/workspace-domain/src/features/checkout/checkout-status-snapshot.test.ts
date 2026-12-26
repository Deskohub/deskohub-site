import { expect, test } from "bun:test";
import { Schema } from "effect";
import { checkoutStatusSnapshotSchema } from "./checkout-status-snapshot";

const readStatus = Schema.decodeUnknownSync(checkoutStatusSnapshotSchema);
const expired = {
  orderId: "72823c14-d2de-4a19-94ec-8b70ad590242",
  returnOutcome: "unknown",
  status: "expired",
  paymentStatus: "expired",
  fulfillmentStatus: "not_started",
  kind: "cowork",
};

test("an order's status says when it can't be paid again", () => {
  const closed = {
    ...expired,
    paymentRetryUnavailable: true,
    paymentUnfinishedAtBankStep: true,
  };
  expect<unknown>(readStatus(closed)).toEqual(closed);
});

// The RPC carries the status as plain JSON, so this reader alone decides
// whether a released website still reads what a newer backend sends.
test("drops a field a later backend adds", () => {
  expect<unknown>(readStatus({ ...expired, fromLaterBackend: true })).toEqual(
    expired
  );
});
