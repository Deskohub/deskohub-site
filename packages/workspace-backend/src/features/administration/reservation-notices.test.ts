import { describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import type { LatePaymentRecoveryState } from "@deskohub/workspace-backend/db/schema";
import {
  getReservationOperatorNotice,
  getReservationStatusNote,
} from "./reservation-notices";

type NoticeRow = Parameters<typeof getReservationStatusNote>[0];

const unconfirmedPayment = "payment_outcome_unconfirmed_before_cleanup";

const dotyposCustomerId = DotyposCustomerIdSchema.make("customer-1");

const booked = {
  dotyposCustomerId,
  failureCode: null,
  fulfilledAt: Temporal.Instant.from("2026-11-01T12:00:00Z"),
  fulfillmentState: "fulfilled",
  paymentState: "paid",
  reservationState: "confirmed",
} as const satisfies NoticeRow;

const released = {
  ...booked,
  fulfilledAt: null,
  fulfillmentState: "not_started",
  paymentState: "expired",
  reservationState: "cancelled",
} as const satisfies NoticeRow;

/** Cleanup kept it, because it couldn't confirm the payment's outcome. */
const underReview = {
  ...released,
  failureCode: unconfirmedPayment,
  paymentState: "pending",
  reservationState: "held",
} as const satisfies NoticeRow;

/** The booking as Dotypos holds it. */
const inDotypos = (status: "CANCELLED" | "CONFIRMED") => ({
  _customerId: dotyposCustomerId,
  status,
});

const operatorNotice = (
  row: NoticeRow,
  nexiRecoveryState?: LatePaymentRecoveryState
) =>
  getReservationOperatorNotice(row, {
    booking: inDotypos("CANCELLED"),
    nexiRecoveryState,
  });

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
      expect(operatorNotice({ ...underReview, [fact]: true })).toEqual({
        kind,
        status,
      });
    }
  );

  test("says when a card payment was recovered", () => {
    expect(operatorNotice(booked, "recovered")).toEqual({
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
        operatorNotice({ ...released, [fact]: true }, "refund_required")
      ).toEqual({ kind, status });
      expect(operatorNotice({ ...released, [fact]: true })).toBeNull();
      // It would tell staff not to fulfill a booking that stands.
      expect(
        operatorNotice({ ...booked, [fact]: true }, "refund_required")
      ).toBeNull();
    }
  );

  test("asks for a payment review only while the payment is open", () => {
    expect(operatorNotice(underReview)).toEqual({
      kind: "payment_review",
      status: "warning",
    });
    expect(
      operatorNotice({ ...booked, failureCode: unconfirmedPayment })
    ).toBeNull();
  });

  test("shows no notice for another failure", () => {
    expect(
      operatorNotice({ ...underReview, failureCode: "dotypos_booking_failed" })
    ).toBeNull();
  });

  test("says a cancelled booking is still confirmed in Dotypos ahead of its refund, not of its recovery", () => {
    const notice = (row: NoticeRow) =>
      getReservationOperatorNotice(row, {
        booking: inDotypos("CONFIRMED"),
        nexiRecoveryState: "refund_required",
      })?.kind;
    const cancelled = { ...booked, reservationState: "cancelled" } as const;

    expect(notice({ ...cancelled, latePaymentRefundOwed: true })).toBe(
      "confirmed_in_dotypos"
    );
    expect(notice({ ...cancelled, latePaymentRecovering: true })).toBe(
      "late_payment_recovery_in_progress"
    );
    expect(notice(booked)).toBeUndefined();
  });
});

describe("getReservationStatusNote", () => {
  const quiet = {
    booking: inDotypos("CONFIRMED"),
    refunded: false,
  } as const;

  test("puts a refund owed ahead of every other note", () => {
    expect(
      getReservationStatusNote(
        { ...underReview, latePaymentRecovering: true, refundOwed: true },
        { booking: inDotypos("CANCELLED"), refunded: true }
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
    const refunded = { booking: inDotypos("CANCELLED"), refunded: true };
    expect(getReservationStatusNote(released, refunded)).toBe("refunded");
    expect(
      getReservationStatusNote({ ...booked, withdrawn: true }, refunded)
    ).toBe("refunded");
    expect(
      getReservationStatusNote(booked, { ...quiet, refunded: true })
    ).toBeNull();
  });

  test("notes a payment review ahead of a Dotypos cancellation", () => {
    expect(
      getReservationStatusNote(underReview, {
        ...quiet,
        booking: inDotypos("CANCELLED"),
      })
    ).toBe("payment_review");
  });

  test("notes a booking Dotypos cancelled while Workspace still holds the reservation", () => {
    const cancelledInDotypos = {
      ...quiet,
      booking: inDotypos("CANCELLED"),
    } as const;
    expect(getReservationStatusNote(booked, cancelledInDotypos)).toBe(
      "cancelled_in_dotypos"
    );
    expect(getReservationStatusNote(released, cancelledInDotypos)).toBeNull();
  });

  test("has no note for a settled reservation or one without a live booking", () => {
    expect(getReservationStatusNote(booked, quiet)).toBeNull();
    expect(
      getReservationStatusNote(booked, { ...quiet, booking: null })
    ).toBeNull();
  });

  test("notes a cancelled booking Dotypos still holds confirmed for its customer, ahead of its refund", () => {
    const cancelled = {
      ...booked,
      refundOwed: true,
      reservationState: "cancelled",
    } as const;
    expect(getReservationStatusNote(cancelled, quiet)).toBe(
      "confirmed_in_dotypos"
    );
    expect(
      getReservationStatusNote(
        { ...cancelled, latePaymentRecovering: true },
        quiet
      )
    ).toBe("needs_refund");
    // A pass day given to someone else keeps the booking for them.
    expect(
      getReservationStatusNote(cancelled, {
        ...quiet,
        booking: {
          ...inDotypos("CONFIRMED"),
          _customerId: DotyposCustomerIdSchema.make("customer-2"),
        },
      })
    ).toBe("needs_refund");
  });

  test.each(["restorationEmailOwed", "restorationInvoiceOwed"] as const)(
    "notes %s on a restored booking after a Dotypos cancellation",
    (fact) => {
      const restored = { ...booked, [fact]: true };
      expect(getReservationStatusNote(restored, quiet)).toBe(
        "restoration_unfinished"
      );
      expect(
        getReservationStatusNote(restored, {
          ...quiet,
          booking: inDotypos("CANCELLED"),
        })
      ).toBe("cancelled_in_dotypos");
    }
  );
});
