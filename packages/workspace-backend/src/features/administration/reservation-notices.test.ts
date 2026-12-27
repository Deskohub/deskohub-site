import { describe, expect, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import type { LatePaymentRecoveryState } from "@deskohub/workspace-backend/db/schema";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  getReservationOperatorNotice,
  getReservationRestorationNote,
  getReservationStatusNote,
} from "./reservation-notices";

type NoticeRow = Parameters<typeof getReservationStatusNote>[0];

const unconfirmedPayment = "payment_outcome_unconfirmed_before_cleanup";

const dotyposCustomerId = DotyposCustomerIdSchema.make("customer-1");

const booked = {
  dotyposCustomerId,
  passId: null,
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
) => getReservationOperatorNotice(row, { nexiRecoveryState });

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
});

describe("getReservationRestorationNote", () => {
  const evidence = { booking: inDotypos("CONFIRMED"), refunded: false };
  const cancelled = {
    ...booked,
    refundOwed: true,
    reservationState: "cancelled",
  } as const;

  test("notes a cancelled booking Dotypos still holds confirmed, beside a refund released readers still see", () => {
    expect(getReservationRestorationNote(cancelled, evidence)).toBe(
      "confirmed_in_dotypos"
    );
    expect(getReservationStatusNote(cancelled, evidence)).toBe("needs_refund");
    expect(getReservationRestorationNote(booked, evidence)).toBeNull();
  });

  test.each([
    ["a late payment being recovered", { latePaymentRecovering: true }, {}],
    ["a late payment to review", { latePaymentNeedsReview: true }, {}],
    [
      "a booking given to another customer",
      {},
      { _customerId: DotyposCustomerIdSchema.make("customer-2") },
    ],
    [
      "the day of an Unlimited pass",
      { passId: orderIdSchema.make("0198c1a2-61c4-7e64-83f3-b3b69dc0dac6") },
      {},
    ],
  ] as const)("leaves out %s", (_, row, booking) => {
    expect(
      getReservationRestorationNote(
        { ...cancelled, ...row },
        { ...evidence, booking: { ...evidence.booking, ...booking } }
      )
    ).toBeNull();
  });

  test.each(["restorationEmailOwed", "restorationInvoiceOwed"] as const)(
    "notes %s on a restored booking once no status note is left",
    (fact) => {
      const restored = { ...booked, [fact]: true };
      expect(getReservationRestorationNote(restored, evidence)).toBe(
        "restoration_unfinished"
      );
      expect(
        getReservationRestorationNote(restored, {
          ...evidence,
          booking: inDotypos("CANCELLED"),
        })
      ).toBeNull();
    }
  );
});
