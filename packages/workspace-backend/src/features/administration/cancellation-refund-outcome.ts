import type {
  PaymentAttemptState,
  PaymentRefundState,
} from "@deskohub/workspace-domain/features/checkout/payment-attempt-states";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { eq, sql } from "drizzle-orm";
import { Effect } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import {
  fioPaymentSettlements,
  latePaymentRecoveries,
  type PaymentAttemptRow,
  passEntryClaims,
  paymentAttempts,
  workspaceReservations,
} from "../../db/schema";
import type { FioSettlementDisposition } from "../../db/schema/fio-payment-settlements";
import type { LatePaymentRecoveryState } from "../../db/schema/late-payment-recoveries";
import type {
  PaymentAttemptUnpaidOutcome,
  PaymentProvider,
} from "../../db/schema/payment-attempts";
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

export type CancellationRefundLateRecoveryFact = {
  readonly state: LatePaymentRecoveryState;
};

export type CancellationRefundOutcomeInput = {
  readonly attempts: readonly CancellationRefundAttemptFact[];
  readonly fioSettlements: readonly CancellationRefundFioFact[];
  readonly lateRecoveries?: readonly CancellationRefundLateRecoveryFact[];
  /**
   * True when the reservation is covered by an Unlimited pass (`pass_id`) or an
   * Entry pack claim (`pass_entry_claims`), matching `reservationSettlement`.
   */
  readonly coveredByPass?: boolean;
};

/**
 * Exhaustive classification over `fioSettlementDispositions`.
 * Only a recorded `"refunded"` transfer is settled; every other disposition
 * (or any unknown future disposition at runtime) keeps payment unresolved.
 */
const fioDispositionStatus = {
  discrepancy: "open",
  winner: "open",
  recovery_pending: "open",
  review_required: "open",
  refund_required: "open",
  refunded: "settled_refunded",
} as const satisfies Record<
  FioSettlementDisposition,
  "open" | "settled_refunded"
>;

/**
 * Exhaustive classification over `latePaymentRecoveryStates`.
 * Pending, processing, and review-required recoveries keep payment unresolved;
 * recovered and refund_required defer to the linked payment attempt's own
 * `refundState` while still preventing a `"none"` claim.
 */
const lateRecoveryBlocksResolution = {
  pending: true,
  processing: true,
  recovered: false,
  refund_required: false,
  review_required: true,
} as const satisfies Record<LatePaymentRecoveryState, boolean>;

/**
 * Exhaustive classification over `paymentAttemptUnpaidOutcomes` for non-Fio
 * external attempts in a terminal unpaid state (`failed`, `cancelled`, `expired`).
 * Only attempts whose request never reached the provider or that the provider
 * confirmed abandoned cannot settle later; `null` or `bank_step_unfinished` may
 * still settle via late webhook and require a refund.
 */
const nonFioUnpaidOutcomeCanSettleLater = {
  request_not_sent: false,
  fallback_eligible: false,
  bank_step_unfinished: true,
  abandoned: false,
} as const satisfies Record<PaymentAttemptUnpaidOutcome, boolean>;

const providerKind = {
  internal: "internal",
  nexi: "non_fio_external",
  mock: "non_fio_external",
  fio: "fio_external",
} as const satisfies Record<
  PaymentProvider,
  "internal" | "non_fio_external" | "fio_external"
>;

const attemptStateCategory = {
  created: "in_flight",
  pending: "in_flight",
  paid: "paid",
  failed: "terminal_unpaid",
  cancelled: "terminal_unpaid",
  expired: "terminal_unpaid",
} as const satisfies Record<
  PaymentAttemptState,
  "in_flight" | "paid" | "terminal_unpaid"
>;

const refundStateCategory = {
  not_required: "not_required",
  required: "required",
  refunded: "refunded",
} as const satisfies Record<
  PaymentRefundState,
  "not_required" | "required" | "refunded"
>;

type ClassifiedAttempt =
  | { readonly kind: "zero_payable" }
  | {
      readonly kind: "paid_refunded";
      readonly attempt: CancellationRefundAttemptFact;
      readonly refundedAmountValue: number;
    }
  | { readonly kind: "conclusively_unpaid_non_fio" }
  | { readonly kind: "ambiguous_or_open" };

const providerKindMap: ReadonlyMap<
  string,
  (typeof providerKind)[PaymentProvider]
> = new Map(Object.entries(providerKind));

const attemptStateCategoryMap: ReadonlyMap<
  string,
  (typeof attemptStateCategory)[PaymentAttemptState]
> = new Map(Object.entries(attemptStateCategory));

const refundStateCategoryMap: ReadonlyMap<
  string,
  (typeof refundStateCategory)[PaymentRefundState]
> = new Map(Object.entries(refundStateCategory));

const nonFioUnpaidOutcomeCanSettleLaterMap: ReadonlyMap<string, boolean> =
  new Map(Object.entries(nonFioUnpaidOutcomeCanSettleLater));

const fioDispositionStatusMap: ReadonlyMap<
  string,
  (typeof fioDispositionStatus)[FioSettlementDisposition]
> = new Map(Object.entries(fioDispositionStatus));

const lateRecoveryBlocksResolutionMap: ReadonlyMap<string, boolean> = new Map(
  Object.entries(lateRecoveryBlocksResolution)
);

const classifyPaymentAttempt = (
  attempt: CancellationRefundAttemptFact
): ClassifiedAttempt => {
  const provider = providerKindMap.get(attempt.provider);
  const state = attemptStateCategoryMap.get(attempt.state);
  const refundState = refundStateCategoryMap.get(attempt.refundState);

  if (!provider || !state || !refundState) {
    return { kind: "ambiguous_or_open" };
  }

  if (provider === "internal") {
    return state === "paid" &&
      attempt.amountValue === 0 &&
      refundState === "not_required"
      ? { kind: "zero_payable" }
      : { kind: "ambiguous_or_open" };
  }

  if (state === "paid") {
    if (
      attempt.amountValue > 0 &&
      refundState === "refunded" &&
      attempt.refundedAmountValue !== null &&
      attempt.refundedAmountValue > 0
    ) {
      return {
        kind: "paid_refunded",
        attempt,
        refundedAmountValue: attempt.refundedAmountValue,
      };
    }
    return { kind: "ambiguous_or_open" };
  }

  // A bank QR transfer can arrive after local cancellation or expiry regardless
  // of the local attempt state.
  if (provider === "fio_external" || state === "in_flight") {
    return { kind: "ambiguous_or_open" };
  }

  if (attempt.unpaidOutcome === null) {
    return { kind: "ambiguous_or_open" };
  }

  const canSettleLater = nonFioUnpaidOutcomeCanSettleLaterMap.get(
    attempt.unpaidOutcome
  );
  if (canSettleLater === undefined || canSettleLater) {
    return { kind: "ambiguous_or_open" };
  }

  return { kind: "conclusively_unpaid_non_fio" };
};

/**
 * Derives what the cancellation email may honestly state about payment from
 * the server's authoritative payment, Fio settlement, late-payment recovery,
 * and pass-coverage facts at send time:
 *
 * - `full` / `partial` only when every paid external attempt is recorded
 *   `refunded`, no other external attempt can still settle later (including
 *   failed/cancelled card attempts with null outcome or any unpaid Fio QR
 *   attempt), and no Fio settlement or late-payment recovery is open.
 * - `none` only when it is certain nothing was ever payable: zero external
 *   attempts, zero Fio settlements, zero late-payment recoveries, and either
 *   covered by a pass or settled by a zero-amount internal payment.
 * - `follow-up` in every other case, including failed, cancelled, expired,
 *   pending, unknown, or unreadable payment states.
 */
export const resolveCancellationRefundOutcome = (
  input: CancellationRefundOutcomeInput
): ReservationCancellationRefund => {
  const {
    attempts,
    fioSettlements,
    lateRecoveries = [],
    coveredByPass = false,
  } = input;

  for (const settlement of fioSettlements) {
    const status = fioDispositionStatusMap.get(settlement.disposition);
    if (status !== "settled_refunded") {
      return { kind: "follow-up" };
    }
  }

  for (const recovery of lateRecoveries) {
    const blocks = lateRecoveryBlocksResolutionMap.get(recovery.state);
    if (blocks === undefined || blocks) {
      return { kind: "follow-up" };
    }
  }

  const paidRefunded: Array<{
    readonly attempt: CancellationRefundAttemptFact;
    readonly refundedAmountValue: number;
  }> = [];
  let zeroPayableCount = 0;
  let externalAttemptCount = 0;

  for (const attempt of attempts) {
    const classified = classifyPaymentAttempt(attempt);
    if (classified.kind === "ambiguous_or_open") {
      return { kind: "follow-up" };
    }
    if (classified.kind === "paid_refunded") {
      externalAttemptCount += 1;
      paidRefunded.push(classified);
    } else if (classified.kind === "conclusively_unpaid_non_fio") {
      externalAttemptCount += 1;
    } else {
      zeroPayableCount += 1;
    }
  }

  if (paidRefunded.length > 0) {
    const first = paidRefunded[0];
    if (!first) return { kind: "follow-up" };

    let totalPaid = 0;
    let totalRefunded = 0;
    for (const { attempt, refundedAmountValue } of paidRefunded) {
      if (
        attempt.currency !== first.attempt.currency ||
        attempt.amountExponent !== first.attempt.amountExponent
      ) {
        return { kind: "follow-up" };
      }
      totalPaid += attempt.amountValue;
      totalRefunded += refundedAmountValue;
    }

    if (totalRefunded >= totalPaid) {
      return { kind: "full" };
    }
    return {
      kind: "partial",
      amount: {
        value: totalRefunded,
        exponent: first.attempt.amountExponent,
        currency: first.attempt.currency,
      },
    };
  }

  if (
    externalAttemptCount === 0 &&
    fioSettlements.length === 0 &&
    lateRecoveries.length === 0 &&
    (coveredByPass || zeroPayableCount > 0)
  ) {
    return { kind: "none" };
  }

  return { kind: "follow-up" };
};

/**
 * Reads the reservation's stored payment, Fio settlement, late-payment
 * recovery, and pass-coverage facts at the moment the cancellation email is
 * sent. Never fails the email send: a read failure falls back to `follow-up`.
 */
export const readCancellationRefundOutcome = (
  db: WorkspaceDatabase["Service"]["db"],
  reservationId: WorkspaceReservationId
): Effect.Effect<ReservationCancellationRefund> =>
  Effect.gen(function* () {
    const [attempts, fioSettlements, lateRecoveries, reservationRows, claims] =
      yield* Effect.all([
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
        db
          .select({
            state: latePaymentRecoveries.state,
          })
          .from(latePaymentRecoveries)
          .where(
            eq(latePaymentRecoveries.workspaceReservationId, reservationId)
          ),
        db
          .select({
            passId: workspaceReservations.passId,
          })
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, reservationId))
          .limit(1),
        db
          .select({
            reservationId: passEntryClaims.reservationId,
          })
          .from(passEntryClaims)
          .where(eq(passEntryClaims.reservationId, reservationId))
          .limit(1),
      ]);
    const coveredByPass =
      Boolean(reservationRows[0]?.passId) || claims.length > 0;
    return resolveCancellationRefundOutcome({
      attempts,
      fioSettlements,
      lateRecoveries,
      coveredByPass,
    });
  }).pipe(
    Effect.catch((cause) =>
      Effect.logWarning(
        "Cancellation refund outcome could not be read; falling back to payment follow-up.",
        {
          code: "cancellation-email.refund-outcome-unavailable",
          workspaceReservationId: reservationId,
          errorTag: cause._tag,
        }
      ).pipe(
        Effect.as({ kind: "follow-up" } satisfies ReservationCancellationRefund)
      )
    )
  );
