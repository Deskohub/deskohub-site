import { describe, expect, test } from "bun:test";
import {
  getReservationOperatorNotice,
  getReservationStatusNote,
} from "./reservation-notices";
import type { ReservationStatusInput } from "./reservation-status-facts";

const unconfirmedPayment = "payment_outcome_unconfirmed_before_cleanup";

const booked = {
  failureCode: null,
  fulfilledAt: Temporal.Instant.from("2026-11-01T12:00:00Z"),
  fulfillmentState: "fulfilled",
  paymentState: "paid",
  reservationState: "confirmed",
} as const satisfies ReservationStatusInput;

const released = {
  ...booked,
  fulfilledAt: null,
  fulfillmentState: "not_started",
  paymentState: "expired",
  reservationState: "cancelled",
} as const satisfies ReservationStatusInput;

/** Cleanup kept it, because it couldn't confirm the payment's outcome. */
const underReview = {
  ...released,
  failureCode: unconfirmedPayment,
  paymentState: "pending",
  reservationState: "held",
} as const satisfies ReservationStatusInput;

describe("getReservationOperatorNotice", () => {
  test.each([
    ["latePaymentRecovering", "late_payment_recovery_in_progress", "warning"],
    [
      "latePaymentNeedsReview",
      "late_payment_recovery_review_required",
      "error",
    ],
  ] as const)(
    "says %s ahead of a payment review, whoever collected the payment",
    (fact, kind, status) => {
      expect(
        getReservationOperatorNotice(
          { ...underReview, [fact]: true },
          undefined
        )
      ).toEqual({ kind, status });
    }
  );

  test("says when a card payment was recovered", () => {
    expect(getReservationOperatorNotice(booked, "recovered")).toEqual({
      kind: "late_payment_recovered",
      status: "success",
    });
  });

  test.each([
    ["latePaymentRefundOwed", "late_payment_refund_required", "error"],
    ["latePaymentRefunded", "late_payment_refunded", "success"],
  ] as const)(
    "says %s only for a card payment on a reservation that ended",
    (fact, kind, status) => {
      expect(
        getReservationOperatorNotice(
          { ...released, [fact]: true },
          "refund_required"
        )
      ).toEqual({ kind, status });
      expect(
        getReservationOperatorNotice({ ...released, [fact]: true }, undefined)
      ).toBeNull();
      // It would tell staff not to fulfill a booking that stands.
      expect(
        getReservationOperatorNotice(
          { ...booked, [fact]: true },
          "refund_required"
        )
      ).toBeNull();
    }
  );

  test("asks for a payment review only while the payment is open", () => {
    expect(getReservationOperatorNotice(underReview, undefined)).toEqual({
      kind: "payment_review",
      status: "warning",
    });
    expect(
      getReservationOperatorNotice(
        { ...booked, failureCode: unconfirmedPayment },
        undefined
      )
    ).toBeNull();
  });

  test("shows no notice for another failure", () => {
    expect(
      getReservationOperatorNotice(
        { ...underReview, failureCode: "dotypos_booking_failed" },
        undefined
      )
    ).toBeNull();
  });
});

describe("getReservationStatusNote", () => {
  const quiet = { dotyposStatus: "CONFIRMED", refunded: false } as const;

  test("puts a refund owed ahead of every other note", () => {
    expect(
      getReservationStatusNote(
        { ...underReview, latePaymentRecovering: true, refundOwed: true },
        { dotyposStatus: "CANCELLED", refunded: true }
      )
    ).toBe("needs_refund");
  });

  test.each([
    ["latePaymentRecovering", "recovery_in_progress"],
    ["latePaymentNeedsReview", "recovery_review"],
  ] as const)("notes %s ahead of a recorded refund", (fact, note) => {
    expect(
      getReservationStatusNote(
        { ...released, [fact]: true },
        { ...quiet, refunded: true }
      )
    ).toBe(note);
  });

  test("notes a refund on a reservation that ended, not on one that stands", () => {
    const refunded = { ...quiet, refunded: true };
    expect(getReservationStatusNote(released, refunded)).toBe("refunded");
    expect(
      getReservationStatusNote({ ...booked, withdrawn: true }, refunded)
    ).toBe("refunded");
    expect(getReservationStatusNote(booked, refunded)).toBeNull();
  });

  test("notes a payment review ahead of a Dotypos cancellation", () => {
    expect(
      getReservationStatusNote(underReview, {
        ...quiet,
        dotyposStatus: "CANCELLED",
      })
    ).toBe("payment_review");
  });

  test("notes a booking Dotypos cancelled while Workspace still holds the reservation", () => {
    const cancelledInDotypos = {
      ...quiet,
      dotyposStatus: "CANCELLED",
    } as const;
    expect(getReservationStatusNote(booked, cancelledInDotypos)).toBe(
      "cancelled_in_dotypos"
    );
    expect(getReservationStatusNote(released, cancelledInDotypos)).toBeNull();
  });

  test("has no note for a settled reservation or one without a live booking", () => {
    expect(getReservationStatusNote(booked, quiet)).toBeNull();
    expect(
      getReservationStatusNote(booked, { ...quiet, dotyposStatus: undefined })
    ).toBeNull();
  });
});
