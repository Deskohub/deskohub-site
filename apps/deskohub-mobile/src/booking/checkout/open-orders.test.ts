import { expect, test } from "bun:test";
import type { CustomerOrderStatus } from "@deskohub/workspace-customer-api";
import { makeFakeCheckout } from "../testing/fake-checkout";
import { sampleHeldOrder } from "../testing/sample-held-order";
import {
  type OpenOrders,
  ordersAfterAnswer,
  settledByStatus,
} from "./open-orders";

const beforeItsEnd = Date.parse("2098-12-31T23:59:00.000Z");

test("an answer asked before the order changed doesn't settle it", async () => {
  const checkout = await makeFakeCheckout();
  try {
    const asked: OpenOrders = new Map([
      ["order-1", sampleHeldOrder(checkout, "order-1")],
    ]);
    const answer = {
      asked,
      now: beforeItsEnd,
      settle: settledByStatus("order-1", "cancelled"),
    };
    // Paid again meanwhile, say: the same order in a newer state.
    const changed: OpenOrders = new Map([
      ["order-1", sampleHeldOrder(checkout, "order-1")],
    ]);

    expect(ordersAfterAnswer(answer)(changed)).toBe(changed);
    expect(ordersAfterAnswer(answer)(asked).get("order-1")?._tag).toBe("Ended");
  } finally {
    checkout.dispose();
  }
});

test("a server that doesn't know yet takes back nothing it said", async () => {
  const checkout = await makeFakeCheckout();
  try {
    const held: OpenOrders = new Map([
      ["order-1", sampleHeldOrder(checkout, "order-1")],
    ]);
    const answered = (asked: OpenOrders, status: CustomerOrderStatus) =>
      ordersAfterAnswer({
        asked,
        now: beforeItsEnd,
        settle: settledByStatus("order-1", status),
      })(asked);
    for (const status of [
      "fulfilled",
      "fulfillment_failed",
      "expired",
    ] as const) {
      const known = answered(held, status);
      expect(known.get("order-1")).not.toEqual(held.get("order-1"));
      expect(answered(known, "pending")).toBe(known);
    }
  } finally {
    checkout.dispose();
  }
});
