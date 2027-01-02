import type {
  AdministrationReservationPassEntryOutcome,
  AdministrationReservationPaymentFacts,
} from "@deskohub/workspace-admin-api/reservations";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { and, eq, sql } from "drizzle-orm";
import { Effect, Equal } from "effect";
import type { WorkspaceDatabaseClient } from "../../../db/database.service";
import {
  latePaymentRecoveries,
  type PaymentAttemptRow,
  paymentAttempts,
  reservationPaymentWindows,
  type WorkspaceReservationRow,
} from "../../../db/schema";
import { hasReturnableEntry } from "../../passes/backend/entry-pack-redemption";
import { findReservationEntryClaim } from "../../passes/backend/reservation-entry-claim";
import {
  findCancellationRequestedAt,
  isByEndOfDay,
  isWorkspaceCancelling,
} from "./dotypos-cancellation";

type RefundableAttempt = Pick<
  PaymentAttemptRow,
  "provider" | "refundState" | "state"
>;

type PricedAttempt = RefundableAttempt &
  Pick<
    PaymentAttemptRow,
    | "amountExponent"
    | "amountValue"
    | "currency"
    | "refundTargetValue"
    | "refundedAmountValue"
  > & {
    /** Restoring the cancelled booking drops the refund it awaits. */
    readonly droppedByRestore?: boolean;
  };

/**
 * Whether a staff cancellation makes the attempt's whole payment owed back:
 * money that came in from outside Workspace and that no refund settled or
 * awaits yet. The cancellation itself and what staff see before confirming
 * both follow it.
 */
export const isOwedBackByStaffCancellation = (attempt: RefundableAttempt) =>
  attempt.provider !== "internal" &&
  attempt.state === "paid" &&
  attempt.refundState === "not_required";

/**
 * The refunds still awaited that restoring a cancelled booking drops, because
 * the payment pays for the booking again. A losing attempt of a card and QR
 * payment window keeps its own refund. The restore and what staff see before
 * confirming both follow it.
 */
export const isRefundDroppedByRestore = (
  activePaymentAttemptId: PaymentAttemptId | null
) =>
  sql<boolean>`(${paymentAttempts.refundState} = 'required' and (${paymentAttempts.id} is not distinct from ${activePaymentAttemptId} or not exists (select 1 from ${reservationPaymentWindows} where ${reservationPaymentWindows.orderId} = ${paymentAttempts.orderId})))`;

/** What still has to go back of an attempt that awaits its refund. */
const getAwaitedRefund = (attempt: PricedAttempt) =>
  Math.max(
    0,
    (attempt.refundTargetValue ?? attempt.amountValue) -
      (attempt.refundedAmountValue ?? 0)
  );

/** What came in, went back and still has to go back, or null when nothing came in. */
export const getReservationPaymentAmounts = (
  attempts: readonly PricedAttempt[],
  { cancelled }: { readonly cancelled: boolean }
): AdministrationReservationPaymentFacts["amounts"] => {
  const paid = attempts.filter(
    ({ provider, state }) => provider !== "internal" && state === "paid"
  );
  const [first] = paid;
  if (!first) return null;
  const sum = (getValue: (attempt: PricedAttempt) => number): Money => ({
    value: paid.reduce((total, attempt) => total + getValue(attempt), 0),
    exponent: first.amountExponent,
    currency: first.currency,
  });
  const isDropped = ({ droppedByRestore }: PricedAttempt) =>
    cancelled && droppedByRestore === true;
  return {
    paid: sum(({ amountValue }) => amountValue),
    returned: sum(({ refundedAmountValue }) => refundedAmountValue ?? 0),
    toReturn: sum((attempt) =>
      (attempt.refundState === "required" && !isDropped(attempt)) ||
      (!cancelled && isOwedBackByStaffCancellation(attempt))
        ? getAwaitedRefund(attempt)
        : 0
    ),
    dropped: sum((attempt) =>
      isDropped(attempt) ? getAwaitedRefund(attempt) : 0
    ),
  };
};

/** A cancellation already made in Dotypos, as the one under way judges it. */
type DotyposCancellationTiming = {
  /** Staff have to say whether it was made before the booked day ended. */
  readonly asks: boolean;
  /** Workspace saw it before the booked day ended. */
  readonly inTime: boolean;
};

const readPassEntryOutcome = Effect.fnUntraced(function* (
  db: WorkspaceDatabaseClient,
  {
    bookedDay,
    dotyposCancellation,
    reservation: { id, reservationState },
  }: ReservationPaymentFactsInput
) {
  const claim = yield* findReservationEntryClaim(db, id);
  if (!claim) return null;
  if (reservationState === "cancelled") {
    return claim.status === "released" ? "taken_again" : "kept";
  }
  // An entry only held, not spent yet, is let go whenever staff cancel.
  if (claim.status === "reserved") return "returned";
  if (claim.status === "released") return null;
  if (!(yield* hasReturnableEntry(db, id))) return "kept";
  if (dotyposCancellation?.asks) return "staff_decides";
  const requestedAt = isWorkspaceCancelling(reservationState)
    ? yield* findCancellationRequestedAt(db, id)
    : undefined;
  return dotyposCancellation?.inTime ||
    isByEndOfDay(
      requestedAt ?? Temporal.Now.instant(),
      bookedDay ?? Temporal.PlainDate.from(claim.date)
    )
    ? "returned"
    : "kept";
}) satisfies (
  ...args: never
) => Effect.Effect<AdministrationReservationPassEntryOutcome | null, unknown>;

type ReservationPaymentFactsInput = {
  /** The Prague day the booking starts on; null when Dotypos can't say. */
  readonly bookedDay: Temporal.PlainDate | null;
  readonly dotyposCancellation: DotyposCancellationTiming | null;
  readonly reservation: Pick<
    WorkspaceReservationRow,
    | "activePaymentAttemptId"
    | "id"
    | "passId"
    | "paymentState"
    | "reservationState"
  >;
};

/**
 * How the booking was paid, and what cancelling it owes back; for a cancelled
 * booking, what a restore leaves owed and what it drops. Staff
 * see it before they confirm either, and the change reads it again when it
 * acts.
 */
export const readReservationPaymentFacts = Effect.fn(
  "readReservationPaymentFacts"
)(function* (db: WorkspaceDatabaseClient, input: ReservationPaymentFactsInput) {
  const { activePaymentAttemptId, id, passId, paymentState, reservationState } =
    input.reservation;
  const cancelled = reservationState === "cancelled";
  const attempts = yield* db
    .select({
      amountExponent: paymentAttempts.amountExponent,
      amountValue: paymentAttempts.amountValue,
      currency: paymentAttempts.currency,
      droppedByRestore: isRefundDroppedByRestore(activePaymentAttemptId),
      provider: paymentAttempts.provider,
      recoveryState: latePaymentRecoveries.state,
      refundState: paymentAttempts.refundState,
      refundTargetValue: paymentAttempts.refundTargetValue,
      refundedAmountValue: paymentAttempts.refundedAmountValue,
      state: paymentAttempts.state,
    })
    .from(paymentAttempts)
    .leftJoin(
      latePaymentRecoveries,
      and(
        eq(latePaymentRecoveries.paymentAttemptId, paymentAttempts.id),
        eq(latePaymentRecoveries.state, "pending")
      )
    )
    .where(eq(paymentAttempts.workspaceReservationId, id))
    .orderBy(paymentAttempts.createdAt);
  const amounts = getReservationPaymentAmounts(
    attempts.map(({ recoveryState, ...attempt }) =>
      // A staff cancellation settles a late payment still waiting as a refund.
      recoveryState && !cancelled
        ? { ...attempt, state: "paid", refundState: "required" }
        : attempt
    ),
    { cancelled }
  );
  const passEntry = yield* readPassEntryOutcome(db, input);
  const getFunding = () => {
    if (amounts) return "paid";
    if (passId || passEntry) return "pass";
    return paymentState === "paid" ? "free" : "unpaid";
  };
  return {
    funding: getFunding(),
    amounts,
    passEntry,
  } satisfies AdministrationReservationPaymentFacts;
});

/** Whether the facts staff confirmed still hold. */
export const isSamePaymentFacts = (
  seen: AdministrationReservationPaymentFacts,
  current: AdministrationReservationPaymentFacts
) => Equal.equals(seen, current);

/**
 * Whether the money a restore just left behind is what staff confirmed. The
 * refunds it dropped are gone by then, so the rest tells.
 */
export const isConfirmedRestorePayment = (
  confirmed: AdministrationReservationPaymentFacts["amounts"],
  restored: AdministrationReservationPaymentFacts["amounts"]
) =>
  Equal.equals(confirmed?.paid, restored?.paid) &&
  Equal.equals(confirmed?.returned, restored?.returned) &&
  Equal.equals(confirmed?.toReturn, restored?.toReturn);
