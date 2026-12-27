import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { LatePaymentRecoveryState } from "../../db/schema";
import type { AdministrationTimelineItem } from "./administration-reservation-reads";

/** Workspace's attempt to fulfill a reservation that Nexi reported paid late. */
export type LatePaymentRecoveryRow = {
  readonly paymentAttemptId: PaymentAttemptId;
  readonly reservationId: WorkspaceReservationId;
  readonly state: LatePaymentRecoveryState;
  readonly failureCode: string | null;
  readonly verifiedPaidAt: Temporal.Instant;
  readonly completedAt: Temporal.Instant | null;
};

/**
 * The timeline of each late-payment recovery: when it started and, once it
 * completed, how it ended.
 */
export const buildLatePaymentRecoveryTimeline = (
  recoveries: readonly LatePaymentRecoveryRow[]
): readonly AdministrationTimelineItem[] =>
  recoveries.flatMap((recovery) => {
    const detected: AdministrationTimelineItem = {
      id: `late-payment-recovery-${recovery.paymentAttemptId}-detected`,
      event: { source: "reservation", kind: "late_payment_recovery_started" },
      title: "Late payment recovery started",
      description:
        "Nexi reported payment after local expiration. Workspace is checking whether the reservation can still be fulfilled.",
      occurredAt: recovery.verifiedPaidAt.toString(),
      tone: "warning",
    };
    const { state } = recovery;
    // A completed recovery has an outcome state; the database check
    // `late_payment_recoveries_completion_check` pairs the two.
    if (!recovery.completedAt || state === "pending" || state === "processing")
      return [detected];
    return [
      detected,
      {
        id: `late-payment-recovery-${recovery.paymentAttemptId}-${state}`,
        event: {
          source: "reservation",
          kind: (
            {
              recovered: "late_payment_recovered",
              refund_required: "late_payment_recovery_refund_required",
              review_required: "late_payment_recovery_review_required",
            } as const
          )[state],
        },
        title: {
          recovered: "Late payment recovered",
          refund_required: "Late payment — refund required",
          review_required: "Late payment recovery needs review",
        }[state],
        description: {
          recovered:
            "Workspace secured a valid booking and continued normal paid fulfillment.",
          refund_required:
            "The reservation could not be safely recovered. Refund the payment in Nexi.",
          review_required:
            "Workspace could not safely determine or complete recovery. Operator review is required.",
        }[state],
        occurredAt: recovery.completedAt.toString(),
        tone: state === "recovered" ? "positive" : "warning",
      },
    ];
  });
