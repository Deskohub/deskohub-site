import type {
  FulfillmentState,
  PaymentState,
  ReservationHoldOutcome,
  ReservationState,
} from "@deskohub/workspace-backend/db/schema";
import { temporalInstantToDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  eq,
  inArray,
  isNotNull,
  isNull,
  or,
  type SQL,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import {
  contractWithdrawals,
  fioPaymentSettlements,
  invoiceCancellations,
  invoices,
  latePaymentRecoveries,
  paymentAttempts,
  workspaceReservations,
} from "../../db/schema";
import { isChainTail } from "../accounting/invoice-reads";
import { pendingFioRefundCondition } from "../checkout/backend/repositories/fio-payment-settlement.repository";
import { holdsUnsettledProviderMoney } from "../checkout/backend/repositories/unsettled-provider-money";
import { accessUpdateFailedCondition } from "../reservation/backend/access-update-failure";
import { isFulfilledReservation } from "../reservation/fulfilled-reservation";
import { restorationEmailOwedCondition } from "../reservation/owed-restoration-email";

/** What a reservation's related records say about it, read with its row. */
export type ReservationRecordFacts = {
  /** New access details are not getting through (`accessUpdateFailedCondition`). */
  readonly accessUpdateFailed: boolean;
  /** The customer withdrew from the reservation online. */
  readonly withdrawn: boolean;
  /** A step of settling the withdrawal failed and waits for its retry. */
  readonly withdrawalFailing: boolean;
  /** Some payment, card or QR, or the customer's withdrawal owes a refund. */
  readonly refundOwed: boolean;
  /** Workspace is trying to fulfill the reservation a late payment paid for. */
  readonly latePaymentRecovering: boolean;
  /** Recovery stopped, and nobody has decided what happens to the payment. */
  readonly latePaymentNeedsReview: boolean;
  /** A late payment is to be refunded. */
  readonly latePaymentRefundOwed: boolean;
  /** A late payment was refunded, and no other refund is owed. */
  readonly latePaymentRefunded: boolean;
  /** A restore still owes the customer its email (`isRestorationEmailOwed`). */
  readonly restorationEmailOwed: boolean;
  /**
   * A restore still owes the replacement of the invoice cancelled with the
   * reservation (`isInvoiceReplacedOnRestoration`).
   */
  readonly restorationInvoiceOwed: boolean;
  /** The provider holds money of an unpaid payment only staff can settle. */
  readonly providerMoneyUnsettled: boolean;
};

/** The stored state a reservation's status is read from. */
export type ReservationStatusInput = Partial<ReservationRecordFacts> & {
  readonly holdOutcome?: ReservationHoldOutcome | null;
  readonly fulfillmentState: FulfillmentState;
  readonly fulfilledAt: Temporal.Instant | null;
  readonly paymentState: PaymentState;
  readonly reservationState: ReservationState;
};

/**
 * One fact about a stored reservation, readable from its loaded row and as a
 * SQL condition, so a rule built from facts gives both the same answer.
 */
export type ReservationFact = {
  readonly holds: (reservation: ReservationStatusInput) => boolean;
  /**
   * The condition as it stands now, or at `asOf` as far as a stored
   * timestamp dates it. A fact without one reads as it is now.
   */
  readonly condition: (asOf?: Temporal.Instant) => SQL;
};

const requireCondition = (condition: SQL | undefined) =>
  condition ?? sql`false`;

export const allOf = (
  ...facts: readonly ReservationFact[]
): ReservationFact => ({
  holds: (reservation) => facts.every((fact) => fact.holds(reservation)),
  condition: (asOf) =>
    requireCondition(and(...facts.map((fact) => fact.condition(asOf)))),
});

export const anyOf = (
  ...facts: readonly ReservationFact[]
): ReservationFact => ({
  holds: (reservation) => facts.some((fact) => fact.holds(reservation)),
  condition: (asOf) =>
    requireCondition(or(...facts.map((fact) => fact.condition(asOf)))),
});

export const reservationIs = (
  ...states: readonly ReservationState[]
): ReservationFact => ({
  holds: ({ reservationState }) => states.includes(reservationState),
  condition: () => inArray(workspaceReservations.reservationState, states),
});

export const paymentIs = (
  ...states: readonly PaymentState[]
): ReservationFact => ({
  holds: ({ paymentState }) => states.includes(paymentState),
  condition: () => inArray(workspaceReservations.paymentState, states),
});

export const fulfillmentIs = (
  ...states: readonly FulfillmentState[]
): ReservationFact => ({
  holds: ({ fulfillmentState }) => states.includes(fulfillmentState),
  condition: () => inArray(workspaceReservations.fulfillmentState, states),
});

const holdEndedAs = (outcome: ReservationHoldOutcome): ReservationFact => ({
  holds: ({ holdOutcome }) => holdOutcome === outcome,
  condition: () => eq(workspaceReservations.holdOutcome, outcome),
});

/**
 * A fact whose change the row dates. A legacy row without the timestamp keeps
 * its current state.
 */
const since = (
  fact: ReservationFact,
  enteredAt: SQLWrapper
): ReservationFact => ({
  holds: fact.holds,
  condition: (asOf) =>
    asOf
      ? requireCondition(
          and(
            fact.condition(),
            or(
              sql`${enteredAt} is null`,
              sql`${enteredAt} <= ${temporalInstantToDate(asOf)}`
            )
          )
        )
      : fact.condition(),
});

export const cancelled = since(
  reservationIs("cancelled"),
  workspaceReservations.reservationCancelledAt
);

export const holdExpired = since(
  reservationIs("hold_expired"),
  sql`coalesce(${workspaceReservations.reservationHoldExpiredAt}, ${workspaceReservations.reservationHoldExpiresAt})`
);

/** Its access details reached the customer once (`isFulfilledReservation`). */
export const finished = since(
  {
    holds: isFulfilledReservation,
    condition: () => isNotNull(workspaceReservations.fulfilledAt),
  },
  workspaceReservations.fulfilledAt
);

/** The customer gave up on paying after the provider's cutoff. */
export const paymentAbandoned = holdEndedAs("payment_abandoned");

/**
 * Cleanup kept an unpaid hold, because the provider reported payment activity
 * or its outcome couldn't be verified. A payment that ended since needs no
 * review.
 */
export const heldPaymentNeedsReview = allOf(
  reservationIs("held"),
  paymentIs("pending"),
  holdEndedAs("payment_unconfirmed")
);

const queryBuilder = new QueryBuilder();

/**
 * The facts read from other tables select the reservations they hold for with
 * `id in (select ...)`, not a correlated `exists`. Postgres prices an `exists`
 * once per reservation, and compiles a query priced above its JIT threshold,
 * which takes seconds here. A null in such a set makes `not in` unknown, so
 * the sets leave nulls out.
 */
const hasPaymentAttempt = (condition: SQL | undefined) =>
  inArray(
    workspaceReservations.id,
    queryBuilder
      .select({ id: paymentAttempts.workspaceReservationId })
      .from(paymentAttempts)
      .where(and(isNotNull(paymentAttempts.workspaceReservationId), condition))
  );

const hasLatePayment = (condition: SQL | undefined) =>
  inArray(
    workspaceReservations.id,
    queryBuilder
      .select({ id: latePaymentRecoveries.workspaceReservationId })
      .from(latePaymentRecoveries)
      .innerJoin(
        paymentAttempts,
        eq(paymentAttempts.id, latePaymentRecoveries.paymentAttemptId)
      )
      .where(condition)
  );

const hasWithdrawal = (condition?: SQL) =>
  inArray(
    workspaceReservations.id,
    queryBuilder
      .select({ id: contractWithdrawals.contractId })
      .from(contractWithdrawals)
      .where(
        and(eq(contractWithdrawals.contractKind, "reservation"), condition)
      )
  );

/**
 * A payment refund staff still have to make: an attempt marked for one, or a
 * QR transfer to send back, such as a second or a mismatched one, which its
 * attempt doesn't carry. A withdrawal that owes a refund counts until its
 * cancellation puts the refund on the payment.
 */
const refundOwedCondition = requireCondition(
  or(
    hasPaymentAttempt(eq(paymentAttempts.refundState, "required")),
    inArray(
      workspaceReservations.id,
      queryBuilder
        .select({ id: paymentAttempts.workspaceReservationId })
        .from(fioPaymentSettlements)
        .innerJoin(
          paymentAttempts,
          eq(paymentAttempts.id, fioPaymentSettlements.paymentAttemptId)
        )
        .where(
          and(
            isNotNull(paymentAttempts.workspaceReservationId),
            pendingFioRefundCondition
          )
        )
    ),
    hasWithdrawal(
      sql`${contractWithdrawals.refundAmountValue} > 0 and ${contractWithdrawals.contractCancelledAt} is null`
    )
  )
);

/** Reservations whose latest invoice was cancelled with them. */
const lostInvoiceWithCancellation = inArray(
  workspaceReservations.id,
  queryBuilder
    .select({ id: invoices.workspaceReservationId })
    .from(invoices)
    .innerJoin(
      invoiceCancellations,
      eq(invoiceCancellations.invoiceId, invoices.id)
    )
    .where(
      and(
        isNotNull(invoices.workspaceReservationId),
        eq(invoiceCancellations.cause, "reservation_cancellation"),
        isNull(invoiceCancellations.withdrawalId),
        isChainTail
      )
    )
);

/** The late payments Workspace couldn't recover, which end in a refund. */
const unrecoveredLatePayment = inArray(latePaymentRecoveries.state, [
  "refund_required",
  "review_required",
]);

/**
 * Nothing ever changes a recovery that ended in `review_required`, so the
 * payment's own refund state tells whether staff have decided it.
 */
const recordConditions = {
  accessUpdateFailed: accessUpdateFailedCondition,
  withdrawn: hasWithdrawal(),
  withdrawalFailing: hasWithdrawal(
    sql`${contractWithdrawals.settledAt} is null
    and (
      (${contractWithdrawals.receiptSentAt} is null
        and ${contractWithdrawals.receiptFailureCode} is not null)
      or (${contractWithdrawals.operatorNotifiedAt} is null
        and ${contractWithdrawals.operatorNoticeFailureCode} is not null)
      or (${contractWithdrawals.contractCancelledAt} is null
        and ${contractWithdrawals.cancellationFailureCode} is not null)
    )`
  ),
  refundOwed: refundOwedCondition,
  latePaymentRecovering: hasLatePayment(
    inArray(latePaymentRecoveries.state, ["pending", "processing"])
  ),
  latePaymentNeedsReview: hasLatePayment(
    and(
      eq(latePaymentRecoveries.state, "review_required"),
      eq(paymentAttempts.refundState, "not_required")
    )
  ),
  latePaymentRefundOwed: hasLatePayment(
    and(unrecoveredLatePayment, eq(paymentAttempts.refundState, "required"))
  ),
  latePaymentRefunded: requireCondition(
    and(
      hasLatePayment(
        and(unrecoveredLatePayment, eq(paymentAttempts.refundState, "refunded"))
      ),
      sql`not ${refundOwedCondition}`
    )
  ),
  restorationEmailOwed: requireCondition(restorationEmailOwedCondition),
  restorationInvoiceOwed: requireCondition(
    and(
      eq(workspaceReservations.reservationState, "confirmed"),
      lostInvoiceWithCancellation
    )
  ),
  providerMoneyUnsettled: hasPaymentAttempt(holdsUnsettledProviderMoney),
} satisfies Record<keyof ReservationRecordFacts, SQL>;

/** The record facts as columns, to select with a reservation's row. */
export const reservationRecordFactsSelection = {
  accessUpdateFailed: sql<boolean>`${recordConditions.accessUpdateFailed}`,
  withdrawn: sql<boolean>`${recordConditions.withdrawn}`,
  withdrawalFailing: sql<boolean>`${recordConditions.withdrawalFailing}`,
  refundOwed: sql<boolean>`${recordConditions.refundOwed}`,
  latePaymentRecovering: sql<boolean>`${recordConditions.latePaymentRecovering}`,
  latePaymentNeedsReview: sql<boolean>`${recordConditions.latePaymentNeedsReview}`,
  latePaymentRefundOwed: sql<boolean>`${recordConditions.latePaymentRefundOwed}`,
  latePaymentRefunded: sql<boolean>`${recordConditions.latePaymentRefunded}`,
  restorationEmailOwed: sql<boolean>`coalesce(${recordConditions.restorationEmailOwed}, false)`,
  restorationInvoiceOwed: sql<boolean>`${recordConditions.restorationInvoiceOwed}`,
  providerMoneyUnsettled: sql<boolean>`${recordConditions.providerMoneyUnsettled}`,
} satisfies Record<keyof ReservationRecordFacts, SQL<boolean>>;

const recorded = (name: keyof ReservationRecordFacts): ReservationFact => ({
  holds: (reservation) => reservation[name] === true,
  condition: () => recordConditions[name],
});

export const refundOwed = recorded("refundOwed");
export const withdrawalFailing = recorded("withdrawalFailing");
export const latePaymentRecovering = recorded("latePaymentRecovering");
export const latePaymentNeedsReview = recorded("latePaymentNeedsReview");
export const latePaymentRefundOwed = recorded("latePaymentRefundOwed");
export const latePaymentRefunded = recorded("latePaymentRefunded");
export const providerMoneyUnsettled = recorded("providerMoneyUnsettled");

export const withdrawn: ReservationFact = {
  ...recorded("withdrawn"),
  condition: (asOf) =>
    asOf
      ? hasWithdrawal(
          sql`${contractWithdrawals.submittedAt} <= ${temporalInstantToDate(asOf)}`
        )
      : recordConditions.withdrawn,
};

/** The confirmation, or a finished booking's new access details, failed. */
export const deliveryFailed = anyOf(
  fulfillmentIs("failed"),
  recorded("accessUpdateFailed")
);

/** A restore stands, and its email or its new invoice is still owed. */
export const restorationUnfinished = anyOf(
  recorded("restorationEmailOwed"),
  recorded("restorationInvoiceOwed")
);

/** The payment went through, or confirming the reservation has begun. */
export const pastPayment = anyOf(
  paymentIs("paid"),
  fulfillmentIs("processing", "awaiting_delivery"),
  reservationIs("confirming", "confirmed")
);
