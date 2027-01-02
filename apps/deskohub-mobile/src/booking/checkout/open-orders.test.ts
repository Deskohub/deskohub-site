import { expect, test } from "bun:test";
import {
  type CustomerOrderStatus,
  CustomerReservationOrderId,
  type CustomerReservationStatus,
} from "@deskohub/workspace-customer-api";
import { Option } from "effect";
import { makeFakeCheckout } from "../testing/fake-checkout";
import { sampleHeldOrder } from "../testing/sample-held-order";
import {
  OpenOrder,
  type OpenOrders,
  ordersAfterAnswer,
  settledByHistory,
  settledByStatus,
} from "./open-orders";

const listed = (status: CustomerReservationStatus) =>
  settledByHistory(
    [{ orderId: CustomerReservationOrderId.make("order-1"), status }],
    Option.none()
  );

const beforeItsEnd = Date.parse("2098-12-31T23:59:00.000Z");

test("only a read asked during an order's attempt settles it", async () => {
  const checkout = await makeFakeCheckout();
  try {
    const held = sampleHeldOrder(checkout, "order-1");
    const { attempt, request } = held;
    const sent = { attempt, request, sentBy: undefined };
    const unpaid = OpenOrder.Sent({ ...sent, status: "pending" });
    const confirmed = OpenOrder.Sent({ ...sent, status: "confirmed" });
    const attention = OpenOrder.Sent({ ...sent, status: "requires-attention" });
    const ended = OpenOrder.Ended({ attempt, request });
    const answers = {
      "list: cancelled": listed("cancelled"),
      "list: confirmed": listed("confirmed"),
      "list: pending": listed("pending"),
      "list: missing": settledByHistory([], Option.none()),
      "status: cancelled": settledByStatus("order-1", "cancelled"),
      "status: expired": settledByStatus("order-1", "expired"),
      "status: payment_failed": settledByStatus("order-1", "payment_failed"),
      "status: fulfilled": settledByStatus("order-1", "fulfilled"),
      "status: pending": settledByStatus("order-1", "pending"),
    };
    const ends = [
      "list: cancelled",
      "status: cancelled",
      "status: expired",
      "status: payment_failed",
    ];
    for (const [answer, settle] of Object.entries(answers)) {
      const settled = (asked: OpenOrder | undefined, order: OpenOrder) =>
        ordersAfterAnswer({
          asked: new Map(asked && [["order-1", asked]]),
          now: beforeItsEnd,
          settle,
        })(new Map([["order-1", order]])).get("order-1");

      // Asked before the attempt began, it says nothing of it.
      const older = { ...unpaid, attempt: Symbol("older attempt") };
      for (const order of [held, unpaid, confirmed, attention, ended]) {
        expect([answer, settled(older, order)]).toEqual([answer, order]);
        expect([answer, settled(undefined, order)]).toEqual([answer, order]);
      }
      // Asked during it, an end replaces any outcome that came meanwhile,
      // and nothing else does.
      for (const order of [confirmed, attention, ended]) {
        for (const asked of [held, unpaid]) {
          expect([answer, settled(asked, order)]).toEqual([
            answer,
            ends.includes(answer) ? ended : order,
          ]);
        }
      }
    }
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
