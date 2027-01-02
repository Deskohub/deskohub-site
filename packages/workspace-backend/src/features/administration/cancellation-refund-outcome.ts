import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import {
  fioPaymentSettlements,
  type PaymentAttemptRow,
  paymentAttempts,
} from "../../db/schema";
import type { FioSettlementDisposition } from "../../db/schema/fio-payment-settlements";
import type { ReservationCancellationRefund } from "../../emails/reservation-cancellation";

export type CancellationRefundAttemptFact = Pick<
  PaymentAttemptRow,
  | "amountExponent"
  | "amountValue"
  | "currency"
  | "provider"
  | "refundState"
  | "refundedAmountValue"
  | "state"
  | "unpaidOutcome"
>;

export type CancellationRefundFioFact = {
  readonly disposition: FioSettlementDisposition;
};

const pendingFioDispositions = new Set<FioSettlementDisposition>([
  "discrepancy",
  "recovery_pending",
  "review_required",
  "refund_required",
]);

/**
 * Derives what the cancellation email may honestly state about payment from
 * the reservation's stored payment attempts and Fio settlements at send time:
 *
 * - `full` only when every paid external attempt is recorded `refunded` and
 *   total refunded covers total paid, with no pending/unsettled transfers.
 * - `partial` only when every paid external attempt is recorded `refunded`,
 *   total refunded is positive and strictly less than total paid, and nothing
 *   is still pending or unsettled.
 * - `none` only when stored attempts show no paid monetary charge and no
 *   unfinished bank step or Fio transfer.
 * - `follow-up` whenever a refund is pending (`required`, even with partial
 *   progress), failed/unrecorded, unsettled, mixed-currency, or unread.
 */
export const resolveCancellationRefundOutcome = (input: {
  readonly attempts: readonly CancellationRefundAttemptFact[];
  readonly fioSettlements: readonly CancellationRefundFioFact[];
}): ReservationCancellationRefund => {
  const { attempts, fioSettlements } = input;
  const hasPendingFio = fioSettlements.some((settlement) =>
    pendingFioDispositions.has(settlement.disposition)
  );
  const externalAttempts = attempts.filter(
    (attempt) => attempt.provider !== "internal"
  );
  const hasUnfinishedExternal = externalAttempts.some(
    (attempt) =>
      attempt.state === "pending" ||
      attempt.unpaidOutcome === "bank_step_unfinished"
  );
  const paidExternal = externalAttempts.filter(
    (attempt) => attempt.state === "paid" && attempt.amountValue > 0
  );

  if (paidExternal.length > 0) {
    if (hasPendingFio || hasUnfinishedExternal) {
      return { kind: "follow-up" };
    }
    const first = paidExternal[0];
    if (!first) return { kind: "follow-up" };

    let totalPaid = 0;
    let totalRefunded = 0;
    for (const attempt of paidExternal) {
      if (
        attempt.refundState !== "refunded" ||
        attempt.refundedAmountValue === null ||
        attempt.refundedAmountValue <= 0 ||
        attempt.currency !== first.currency ||
        attempt.amountExponent !== first.amountExponent
      ) {
        return { kind: "follow-up" };
      }
      totalPaid += attempt.amountValue;
      totalRefunded += attempt.refundedAmountValue;
    }

    if (totalRefunded >= totalPaid) {
      return { kind: "full" };
    }
    return {
      kind: "partial",
      amount: {
        value: totalRefunded,
        exponent: first.amountExponent,
        currency: first.currency,
      },
    };
  }

  if (
    attempts.length === 0 ||
    hasPendingFio ||
    hasUnfinishedExternal ||
    fioSettlements.length > 0
  ) {
    return { kind: "follow-up" };
  }

  return { kind: "none" };
};

/**
 * Reads the reservation's stored payment and Fio settlement facts at the
 * moment the cancellation email is sent. Never fails the email send: a read
 * failure falls back to `follow-up`.
 */
export const readCancellationRefundOutcome = (
  db: WorkspaceDatabase["Service"]["db"],
  reservationId: WorkspaceReservationId
): Effect.Effect<ReservationCancellationRefund> =>
  Effect.gen(function* () {
    const [attempts, fioSettlements] = yield* Effect.all([
      db
        .select({
          amountExponent: paymentAttempts.amountExponent,
          amountValue: paymentAttempts.amountValue,
          currency: paymentAttempts.currency,
          provider: paymentAttempts.provider,
          refundState: paymentAttempts.refundState,
          refundedAmountValue: paymentAttempts.refundedAmountValue,
          state: paymentAttempts.state,
          unpaidOutcome: paymentAttempts.unpaidOutcome,
        })
        .from(paymentAttempts)
        .where(eq(paymentAttempts.workspaceReservationId, reservationId)),
      db
        .select({
          disposition: fioPaymentSettlements.disposition,
        })
        .from(fioPaymentSettlements)
        .where(
          eq(fioPaymentSettlements.orderId, sql<OrderId>`${reservationId}`)
        ),
    ]);
    return resolveCancellationRefundOutcome({ attempts, fioSettlements });
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning(
        "Cancellation refund outcome could not be read; falling back to payment follow-up.",
        { cause, workspaceReservationId: reservationId }
      ).pipe(
        Effect.as({ kind: "follow-up" } satisfies ReservationCancellationRefund)
      )
    )
  );
