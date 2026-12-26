import "@/shared/polyfills/temporal";

import { describe, expect, test } from "bun:test";
import { isCompletedReservation } from "@deskohub/workspace-backend/features/administration/reservation-status";
import type {
  FulfillmentState,
  PaymentState,
  ReservationState,
} from "@/db/schema";
import { canCancelReservation } from "@/features/reservation/reservation-cancellation-policy";
import {
  canRestoreReservation,
  getAdministrationReservationLifecycle,
  getAdministrationReservationStatus,
  getAdministrationReservationStatusNoteFields,
} from "./reservation-status";

const deliveredAt = Temporal.Instant.from("2026-11-01T12:00:00Z");

/** When a reservation in this state that never moved was delivered. */
const deliveryOf = (fulfillmentState: FulfillmentState) =>
  fulfillmentState === "fulfilled" ? deliveredAt : null;

const status = (
  reservationState: ReservationState,
  paymentState: PaymentState,
  fulfillmentState: FulfillmentState
) =>
  getAdministrationReservationStatus({
    fulfillmentState,
    fulfilledAt: deliveryOf(fulfillmentState),
    paymentState,
    reservationState,
  });

describe("administration reservation status", () => {
  test("allows retries only after the cancellation lease expires", () => {
    const now = Temporal.Now.instant();
    expect(
      canCancelReservation(
        {
          dotyposReservationId: "dotypos-reservation",
          fulfillmentState: "processing",
          fulfilledAt: null,
          paymentState: "paid",
          reservationState: "confirmed",
          updatedAt: now,
        },
        now
      )
    ).toBe(false);
    expect(
      canCancelReservation(
        {
          dotyposReservationId: "dotypos-reservation",
          fulfillmentState: "fulfilled",
          fulfilledAt: deliveredAt,
          paymentState: "paid",
          reservationState: "cancelling",
          updatedAt: now,
        },
        now
      )
    ).toBe(false);
    expect(
      canCancelReservation(
        {
          dotyposReservationId: "dotypos-reservation",
          fulfillmentState: "fulfilled",
          fulfilledAt: deliveredAt,
          paymentState: "paid",
          reservationState: "cancelling",
          updatedAt: now.subtract({ minutes: 2 }),
        },
        now
      )
    ).toBe(true);
    expect(
      canCancelReservation(
        {
          dotyposReservationId: "dotypos-reservation",
          fulfillmentState: "not_started",
          fulfilledAt: null,
          paymentState: "pending",
          reservationState: "held",
          updatedAt: now,
        },
        now
      )
    ).toBe(false);
  });

  test("blocks cancellation while confirmation delivery is awaiting", () => {
    const now = Temporal.Now.instant();
    expect(
      canCancelReservation(
        {
          dotyposReservationId: "dotypos-reservation",
          fulfillmentState: "awaiting_delivery",
          fulfilledAt: null,
          paymentState: "paid",
          reservationState: "confirmed",
          updatedAt: now,
        },
        now
      )
    ).toBe(false);
  });

  test.each([
    "not_started",
    "processing",
    "awaiting_delivery",
    "failed",
  ] as const)(
    "allows cancelling a delivered booking whose new access details are %s",
    (fulfillmentState) => {
      const now = Temporal.Now.instant();
      expect(
        canCancelReservation(
          {
            dotyposReservationId: "dotypos-reservation",
            fulfillmentState,
            fulfilledAt: deliveredAt,
            paymentState: "paid",
            reservationState: "confirmed",
            updatedAt: now,
          },
          now
        )
      ).toBe(true);
    }
  );

  test.each([
    ["not_started", "complete", "delivering_confirmation", "neutral"],
    ["processing", "complete", "delivering_confirmation", "neutral"],
    ["awaiting_delivery", "complete", "delivering_confirmation", "neutral"],
    ["failed", "attention", "confirmation_issue", "attention"],
  ] as const)(
    "keeps a delivered booking complete and shows its new access details while they are %s",
    (fulfillmentState, group, code, tone) => {
      const input = {
        fulfillmentState,
        fulfilledAt: deliveredAt,
        paymentState: "paid",
        reservationState: "confirmed",
      } as const;
      expect(getAdministrationReservationStatus(input)).toMatchObject({
        group,
        code,
      });
      expect(getAdministrationReservationLifecycle(input)).toMatchObject({
        currentStage: "complete",
        reachedStages: ["started", "held", "paid", "complete"],
        tone,
      });
      expect(isCompletedReservation(input)).toBe(true);
    }
  );

  test("counts neither an undelivered nor a cancelled booking as completed", () => {
    const delivered = {
      fulfillmentState: "failed",
      fulfilledAt: deliveredAt,
      paymentState: "paid",
      reservationState: "confirmed",
    } as const;
    expect(isCompletedReservation({ ...delivered, fulfilledAt: null })).toBe(
      false
    );
    for (const reservationState of ["cancelling", "cancelled"] as const) {
      expect(isCompletedReservation({ ...delivered, reservationState })).toBe(
        false
      );
    }
    expect(isCompletedReservation({ ...delivered, withdrawn: true })).toBe(
      false
    );
  });

  test.each([
    [
      "confirmed",
      "paid",
      "failed",
      "confirmation_issue",
      "Confirmation issue",
      "attention",
    ],
    [
      "cancellation_failed",
      "failed",
      "not_started",
      "cancellation_issue",
      "Cancellation issue",
      "attention",
    ],
    ["confirmed", "paid", "fulfilled", "complete", "Complete", "complete"],
    [
      "cancelled",
      "cancelled",
      "not_started",
      "cancelled",
      "Cancelled",
      "cancelled",
    ],
    [
      "cancelling",
      "paid",
      "not_started",
      "cancelling",
      "Cancelling",
      "in_progress",
    ],
    [
      "hold_expired",
      "expired",
      "not_started",
      "expired",
      "Expired",
      "cancelled",
    ],
    [
      "confirmed",
      "paid",
      "awaiting_delivery",
      "delivering_confirmation",
      "Delivering confirmation",
      "in_progress",
    ],
    [
      "confirmed",
      "paid",
      "processing",
      "confirming",
      "Confirming",
      "in_progress",
    ],
    [
      "held",
      "pending",
      "not_started",
      "payment_pending",
      "Payment pending",
      "in_progress",
    ],
    [
      "held",
      "failed",
      "not_started",
      "payment_failed",
      "Payment failed",
      "in_progress",
    ],
    [
      "held",
      "expired",
      "not_started",
      "payment_expired",
      "Payment expired",
      "in_progress",
    ],
    [
      "held",
      "not_started",
      "not_started",
      "awaiting_payment",
      "Awaiting payment",
      "in_progress",
    ],
    [
      "draft",
      "not_started",
      "not_started",
      "starting",
      "Starting",
      "in_progress",
    ],
    [
      "creating_hold",
      "not_started",
      "not_started",
      "starting",
      "Starting",
      "in_progress",
    ],
  ] as const)(
    "%s / %s / %s becomes %s (%s)",
    (reservationState, paymentState, fulfillmentState, code, label, group) => {
      expect(status(reservationState, paymentState, fulfillmentState)).toEqual({
        group,
        code,
        label,
      });
    }
  );

  const restorable = {
    dotyposReservationId: "dotypos-reservation",
    failureCode: null,
    paymentState: "paid",
    reservationCancelledAt: Temporal.Instant.from("2026-11-02T10:00:00Z"),
    reservationConfirmedAt: Temporal.Instant.from("2026-11-01T10:00:00Z"),
    reservationHoldExpiredAt: null,
    reservationState: "cancelled",
  } satisfies Parameters<typeof canRestoreReservation>[0];

  test("allows restoring a paid, confirmed reservation that was cancelled", () => {
    expect(
      canRestoreReservation(restorable, { hasActiveSuccessor: false })
    ).toBe(true);
  });

  test.each([
    ["a cancellation in progress", { reservationState: "cancelling" }],
    ["a failed cancellation", { reservationState: "cancellation_failed" }],
    ["a confirmed reservation", { reservationState: "confirmed" }],
    ["an unpaid hold", { paymentState: "cancelled" }],
    ["a forced pending-payment cancellation", { paymentState: "pending" }],
    ["a hold that was never confirmed", { reservationConfirmedAt: null }],
    ["a cancellation without its instant", { reservationCancelledAt: null }],
    [
      "an expired hold",
      {
        reservationHoldExpiredAt: Temporal.Instant.from("2026-11-01T11:00:00Z"),
      },
    ],
    [
      "a recorded failure",
      { failureCode: "payment_abandoned_after_provider_cutoff" },
    ],
    ["a reservation Dotypos doesn't know", { dotyposReservationId: " " }],
  ] as const)("refuses restoring %s", (_case, change) => {
    expect(
      canRestoreReservation(
        { ...restorable, ...change },
        { hasActiveSuccessor: false }
      )
    ).toBe(false);
  });

  test("refuses restoring a reservation its checkout session superseded", () => {
    expect(
      canRestoreReservation(restorable, { hasActiveSuccessor: true })
    ).toBe(false);
  });

  test("keeps cancellation states ahead of fulfillment states", () => {
    expect(status("cancelled", "cancelled", "failed")).toEqual({
      group: "cancelled",
      code: "cancelled",
      label: "Cancelled",
    });
    expect(status("cancellation_failed", "cancelled", "fulfilled")).toEqual({
      group: "attention",
      code: "cancellation_issue",
      label: "Cancellation issue",
    });
  });

  test("names a reservation the customer withdrew from, before or after its cancellation", () => {
    for (const reservationState of [
      "confirmed",
      "cancelling",
      "cancellation_failed",
      "cancelled",
    ] as const) {
      expect(
        getAdministrationReservationStatus({
          fulfillmentState: "fulfilled",
          fulfilledAt: deliveredAt,
          paymentState: "paid",
          reservationState,
          withdrawn: true,
        })
      ).toEqual({
        group: "cancelled",
        code: "withdrawn",
        label: "Withdrawn by customer",
      });
    }
  });

  test("flags a withdrawal whose settlement keeps failing", () => {
    for (const reservationState of ["cancelling", "cancelled"] as const) {
      expect(
        getAdministrationReservationStatus({
          fulfillmentState: "fulfilled",
          fulfilledAt: deliveredAt,
          paymentState: "paid",
          reservationState,
          withdrawalFailing: true,
          withdrawn: true,
        })
      ).toMatchObject({ group: "attention", code: "cancellation_issue" });
    }
  });

  test.each(["restorationEmailOwed", "restorationInvoiceOwed"] as const)(
    "flags a restored booking for attention until its restore is finished: %s",
    (owed) => {
      const restored = {
        fulfillmentState: "fulfilled",
        fulfilledAt: deliveredAt,
        paymentState: "paid",
        reservationState: "confirmed",
      } as const;

      expect(getAdministrationReservationStatus(restored)).toMatchObject({
        group: "complete",
      });
      expect(
        getAdministrationReservationStatus({ ...restored, [owed]: true })
      ).toMatchObject({ group: "attention", code: "confirmation_issue" });
      // The booking itself went through.
      expect(
        getAdministrationReservationLifecycle({ ...restored, [owed]: true })
      ).toEqual(getAdministrationReservationLifecycle(restored));
    }
  );

  test("labels a locally abandoned payment instead of a generic cancellation", () => {
    expect(
      getAdministrationReservationStatus({
        failureCode: "payment_abandoned_after_provider_cutoff",
        fulfillmentState: "not_started",
        fulfilledAt: null,
        paymentState: "expired",
        reservationState: "cancelled",
      })
    ).toEqual({ group: "cancelled", code: "abandoned", label: "Abandoned" });
  });

  test("prioritizes a late payment requiring refund in the primary status", () => {
    expect(
      getAdministrationReservationStatus({
        failureCode: "payment_abandoned_after_provider_cutoff",
        fulfillmentState: "not_started",
        fulfilledAt: null,
        latePaymentRefundOwed: true,
        paymentState: "expired",
        reservationState: "cancelled",
      })
    ).toEqual({
      group: "attention",
      code: "refund_required",
      label: "Refund required",
    });
  });

  test("clears the refund requirement once Nexi reports the refund", () => {
    expect(
      getAdministrationReservationStatus({
        failureCode: "payment_abandoned_after_provider_cutoff",
        fulfillmentState: "not_started",
        fulfilledAt: null,
        latePaymentRefunded: true,
        paymentState: "expired",
        reservationState: "cancelled",
      })
    ).toEqual({ group: "cancelled", code: "refunded", label: "Refunded" });
  });

  test.each([
    ["latePaymentRecovering", "recovering_payment", "Recovering payment"],
    ["latePaymentNeedsReview", "recovery_review", "Recovery review"],
  ] as const)("flags a late payment with %s", (fact, code, label) => {
    expect(
      getAdministrationReservationStatus({
        fulfillmentState: "not_started",
        fulfilledAt: null,
        [fact]: true,
        paymentState: "expired",
        reservationState: "cancelled",
      })
    ).toEqual({ group: "attention", code, label });
  });

  test("keeps the status of a booking whose extra payment was refunded", () => {
    expect(
      getAdministrationReservationStatus({
        fulfillmentState: "fulfilled",
        fulfilledAt: deliveredAt,
        latePaymentRefunded: true,
        paymentState: "paid",
        reservationState: "confirmed",
      })
    ).toMatchObject({ group: "complete", code: "complete" });
  });

  test("flags a hold kept because its payment needs a review", () => {
    const hold = {
      failureCode: "payment_outcome_unconfirmed_before_cleanup",
      fulfillmentState: "not_started",
      fulfilledAt: null,
      paymentState: "pending",
      reservationState: "held",
    } as const;
    expect(getAdministrationReservationStatus(hold)).toMatchObject({
      group: "attention",
      code: "payment_pending",
    });
    // The code outlives the review: the payment went through after it.
    expect(
      getAdministrationReservationStatus({
        ...hold,
        paymentState: "paid",
        reservationState: "confirmed",
      })
    ).toMatchObject({ group: "in_progress", code: "confirming" });
  });
});

describe("administration reservation lifecycle", () => {
  test("shows a live Dotypos cancellation instead of the stale local hold", () => {
    const input = {
      dotyposStatus: "CANCELLED" as const,
      fulfillmentState: "not_started" as const,
      fulfilledAt: null,
      paymentState: "not_started" as const,
      reservationState: "held" as const,
    };

    expect(getAdministrationReservationStatus(input)).toEqual({
      group: "in_progress",
      code: "awaiting_payment",
      label: "Awaiting payment",
    });
    expect(getAdministrationReservationLifecycle(input)).toEqual({
      currentStage: "cancelled",
      condition: "cancelled_in_dotypos",
      label: "Cancelled in Dotypos",
      reachedStages: ["started", "held", "cancelled"],
      tone: "attention",
    });
  });

  test("keeps a fulfilled reservation complete when Dotypos was cancelled", () => {
    const input = {
      dotyposStatus: "CANCELLED" as const,
      fulfillmentState: "fulfilled" as const,
      fulfilledAt: deliveredAt,
      paymentState: "paid" as const,
      reservationState: "confirmed" as const,
    };

    expect(getAdministrationReservationStatus(input)).toEqual({
      group: "complete",
      code: "complete",
      label: "Complete",
    });
    expect(getAdministrationReservationLifecycle(input).currentStage).toBe(
      "cancelled"
    );
  });

  test.each([
    ["draft", "not_started", "not_started", "started", "neutral"],
    ["held", "pending", "not_started", "held", "neutral"],
    ["held", "failed", "not_started", "held", "attention"],
    ["confirmed", "paid", "processing", "paid", "neutral"],
    ["confirmed", "paid", "failed", "paid", "attention"],
    ["confirmed", "paid", "fulfilled", "complete", "positive"],
    ["cancelling", "cancelled", "not_started", "cancelling", "neutral"],
    ["cancelled", "cancelled", "not_started", "cancelled", "neutral"],
    [
      "cancellation_failed",
      "cancelled",
      "not_started",
      "cancellation_failed",
      "attention",
    ],
    ["hold_expired", "expired", "not_started", "hold_expired", "neutral"],
  ] as const)(
    "%s / %s / %s places the journey at %s",
    (reservationState, paymentState, fulfillmentState, currentStage, tone) => {
      expect(
        getAdministrationReservationLifecycle({
          fulfillmentState,
          fulfilledAt: deliveryOf(fulfillmentState),
          paymentState,
          reservationState,
        })
      ).toMatchObject({ currentStage, tone });
    }
  );

  test("places awaiting confirmation delivery at the paid stage without completion", () => {
    expect(
      getAdministrationReservationLifecycle({
        fulfillmentState: "awaiting_delivery",
        fulfilledAt: null,
        paymentState: "paid",
        reservationState: "confirmed",
      })
    ).toEqual({
      currentStage: "paid",
      condition: "being_confirmed",
      label: "Being confirmed",
      reachedStages: ["started", "held", "paid"],
      tone: "neutral",
    });
  });

  test("does not place a hold that never booked at the held stage", () => {
    expect(
      getAdministrationReservationLifecycle({
        fulfillmentState: "not_started",
        fulfilledAt: null,
        paymentState: "not_started",
        reservationState: "hold_expired",
      }).reachedStages
    ).toEqual(["started", "hold_expired"]);
  });

  test("does not claim an expired payment cancelled a live hold", () => {
    expect(
      getAdministrationReservationLifecycle({
        fulfillmentState: "not_started",
        fulfilledAt: null,
        paymentState: "expired",
        reservationState: "held",
      })
    ).toEqual({
      currentStage: "held",
      condition: "payment_expired",
      label: "Payment expired",
      reachedStages: ["started", "held"],
      tone: "attention",
    });
  });

  test("flags unconfirmed provider activity while keeping the hold", () => {
    expect(
      getAdministrationReservationLifecycle({
        failureCode: "payment_outcome_unconfirmed_before_cleanup",
        fulfillmentState: "not_started",
        fulfilledAt: null,
        paymentState: "pending",
        reservationState: "held",
      })
    ).toEqual({
      currentStage: "held",
      condition: "payment_needs_review",
      label: "Payment needs review",
      reachedStages: ["started", "held"],
      tone: "attention",
    });
  });

  test("shows abandonment as a completed local release", () => {
    expect(
      getAdministrationReservationLifecycle({
        failureCode: "payment_abandoned_after_provider_cutoff",
        fulfillmentState: "not_started",
        fulfilledAt: null,
        paymentState: "expired",
        reservationState: "cancelled",
      })
    ).toMatchObject({
      currentStage: "cancelled",
      condition: "payment_abandoned",
      label: "Payment abandoned; hold released",
      tone: "neutral",
    });
  });

  test("prioritizes a late payment requiring refund over the released hold", () => {
    expect(
      getAdministrationReservationLifecycle({
        failureCode: "payment_abandoned_after_provider_cutoff",
        fulfillmentState: "not_started",
        fulfilledAt: null,
        latePaymentRefundOwed: true,
        paymentState: "expired",
        reservationState: "cancelled",
      })
    ).toMatchObject({
      currentStage: "cancelled",
      condition: "late_payment_refund_required",
      label: "Late payment — refund required",
      tone: "attention",
    });
  });

  test("settles a refunded late payment as a neutral cancellation", () => {
    expect(
      getAdministrationReservationLifecycle({
        fulfillmentState: "not_started",
        fulfilledAt: null,
        latePaymentRefunded: true,
        paymentState: "expired",
        reservationState: "cancelled",
      })
    ).toEqual({
      currentStage: "cancelled",
      condition: "late_payment_refunded",
      label: "Late payment refunded",
      reachedStages: ["started", "held", "cancelled"],
      tone: "neutral",
    });
  });

  test("shows queued late-payment recovery before the refund fallback", () => {
    expect(
      getAdministrationReservationLifecycle({
        fulfillmentState: "not_started",
        fulfilledAt: null,
        latePaymentRecovering: true,
        paymentState: "expired",
        reservationState: "cancelled",
      })
    ).toMatchObject({
      condition: "late_payment_recovery_in_progress",
      label: "Late payment recovery in progress",
      tone: "attention",
    });
  });

  test("keeps a late payment awaiting recovery review cancelled for attention", () => {
    expect(
      getAdministrationReservationLifecycle({
        fulfillmentState: "not_started",
        fulfilledAt: null,
        latePaymentNeedsReview: true,
        paymentState: "paid",
        reservationState: "held",
      })
    ).toMatchObject({
      currentStage: "cancelled",
      condition: "late_payment_recovery_review",
      reachedStages: ["started", "held", "cancelled"],
      tone: "attention",
    });
  });

  test("keeps queued late-payment recovery on a live hold at the held stage", () => {
    expect(
      getAdministrationReservationLifecycle({
        fulfillmentState: "not_started",
        fulfilledAt: null,
        latePaymentRecovering: true,
        paymentState: "paid",
        reservationState: "held",
      })
    ).toMatchObject({
      currentStage: "held",
      condition: "late_payment_recovery_in_progress",
      reachedStages: ["started", "held"],
    });
  });

  test("keeps an active retry held when an older attempt settles late", () => {
    expect(
      getAdministrationReservationLifecycle({
        fulfillmentState: "not_started",
        fulfilledAt: null,
        latePaymentRefundOwed: true,
        paymentState: "pending",
        reservationState: "held",
      })
    ).toEqual({
      currentStage: "held",
      condition: "awaiting_payment",
      label: "Awaiting payment",
      reachedStages: ["started", "held"],
      tone: "neutral",
    });
  });

  test.each([
    ["hold_expired", "hold_expired"],
    ["cancelling", "cancelling"],
    ["cancellation_failed", "cancellation_failed"],
  ] as const)(
    "does not mark %s as cancelled",
    (reservationState, currentStage) => {
      const lifecycle = getAdministrationReservationLifecycle({
        fulfillmentState: "not_started",
        fulfilledAt: null,
        paymentState: "expired",
        reservationState,
      });
      expect(lifecycle.currentStage).toBe(currentStage);
      expect(lifecycle.reachedStages).not.toContain("cancelled");
    }
  );
});

describe("administration reservation status note fields", () => {
  test("pairs a note code with the label the API shows", () => {
    const fields = getAdministrationReservationStatusNoteFields("needs_refund");

    expect(fields.statusNoteCode).toBe("needs_refund");
    expect(fields.statusNote).toEqual(expect.any(String));
    expect(fields.statusNote).not.toBe(
      getAdministrationReservationStatusNoteFields("refunded").statusNote
    );
  });

  test("leaves both fields empty without a note", () => {
    expect(getAdministrationReservationStatusNoteFields(null)).toEqual({
      statusNote: null,
      statusNoteCode: null,
    });
  });
});
