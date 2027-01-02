import { describe, expect, test } from "bun:test";
import type { CustomerOrderStatus } from "@deskohub/workspace-customer-api";
import { Duration, Option } from "effect";
import {
  accountReadAllowance,
  automaticRefreshReserve,
} from "../customer-api/account-read-budget";
import { nextPaymentReturnPoll } from "./payment-return-polling";

const enoughBudget = 20;

const delaysUntilStop = (status: CustomerOrderStatus) => {
  const delays: Array<number> = [];
  for (let attempt = 0; attempt < 100; attempt++) {
    const next = nextPaymentReturnPoll(attempt, enoughBudget, status);
    if (Option.isNone(next)) return delays;
    delays.push(Duration.toSeconds(next.value));
  }
  throw new Error("the schedule never stopped");
};

describe("nextPaymentReturnPoll", () => {
  test("polls a waiting order nine times before stopping", () => {
    expect(delaysUntilStop("paid_waiting_fulfillment")).toEqual([
      3, 3, 5, 5, 10, 15, 20, 30, 60,
    ]);
  });

  test("also schedules a read while payment or delivery is pending", () => {
    for (const status of [
      "late_payment_checking",
      "paid_awaiting_delivery",
      "pending",
    ] as const) {
      expect(nextPaymentReturnPoll(0, enoughBudget, status)).toEqual(
        Option.some(Duration.seconds(3))
      );
    }
  });

  test.each([
    "created",
    "fulfilled",
    "payment_failed",
    "cancelled",
    "expired",
    "fulfillment_failed",
    "payment_pending_delayed",
    "paid_fulfillment_delayed",
    "paid_delivery_delayed",
    "late_payment_refund",
    "late_payment_review",
  ] as const)("stops on %s", (status) => {
    expect(nextPaymentReturnPoll(0, enoughBudget, status)).toEqual(
      Option.none()
    );
  });

  test("stops once the reads left are kept for the customer", () => {
    const kept = automaticRefreshReserve;
    expect(Option.isSome(nextPaymentReturnPoll(2, kept, "pending"))).toBe(true);
    expect(nextPaymentReturnPoll(2, kept - 1, "pending")).toEqual(
      Option.none()
    );
  });

  // The day the server's budget comment counts: opening the app, a booking,
  // a look at My bookings, then a second booking.
  test("checks a day's second booking until its payment settles", () => {
    const opening = 3;
    const booking = 12;
    const lists = 2;
    let spent = opening + booking + lists + 1;
    for (let poll = 0; poll < 9; poll += 1) {
      spent += 1;
      const left = accountReadAllowance.reads - spent;
      expect(Option.isSome(nextPaymentReturnPoll(poll, left, "pending"))).toBe(
        true
      );
    }
  });
});
