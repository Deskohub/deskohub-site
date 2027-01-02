import type {
  AdministrationReservationPassEntryOutcome,
  AdministrationReservationPaymentFacts,
} from "@deskohub/workspace-admin-api/reservations";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { findWorkspaceCurrencyDefinition } from "@deskohub/workspace-domain/shared/money/currencies";
import { censorLogValue } from "@deskohub/workspace-telemetry/censorship";
import { and, asc, eq, sql } from "drizzle-orm";
import { BigDecimal, Effect } from "effect";
import type { WorkspaceDatabaseClient } from "../../../db/database.service";
import {
  fioPaymentSettlements,
  latePaymentRecoveries,
  type PaymentAttemptRow,
  paymentAttempts,
  reservationPaymentWindows,
  type WorkspaceReservationRow,
} from "../../../db/schema";
import {
  incomingCredit,
  pendingFioRefund,
} from "../../checkout/backend/repositories/fio-payment-settlement.repository";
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
 * awaits yet. Restates `completeRequestedCancellation` in the reservation
 * repository.
 */
const isOwedBackByStaffCancellation = (attempt: RefundableAttempt) =>
  attempt.provider !== "internal" &&
  attempt.state === "paid" &&
  attempt.refundState === "not_required";

/**
 * The refunds still awaited that restoring a cancelled booking drops, because
 * the payment pays for the booking again. A losing attempt of a card and QR
 * payment window keeps its own refund. Restates `markAdministrationRestored` in the
 * reservation repository.
 */
const isRefundDroppedByRestore = (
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

/**
 * A bank transfer received for the booking beside the payments its attempts
 * count, such as the same payment sent twice.
 */
type ExtraTransfer = {
  readonly amount: { readonly value: number; readonly exponent: number };
  readonly currency: string;
  readonly refunded: boolean;
  /** Staff owe it back once the booking is cancelled. */
  readonly owedWhenCancelled: boolean;
  /** Staff owe it back while the booking stands. */
  readonly owedWhenStanding: boolean;
};

type ReservationPaymentAmounts =
  AdministrationReservationPaymentFacts["amounts"];

/** One receipt: what came in, went back, and what a change does with the rest. */
type Receipt = {
  readonly currency: string;
  readonly exponent: number;
  readonly paid: number;
  readonly returned: number;
  readonly toReturn: number;
  readonly dropped: number;
};

const toAttemptReceipt = (
  attempt: PricedAttempt,
  cancelled: boolean
): Receipt => {
  const dropped = cancelled && attempt.droppedByRestore === true;
  const owed =
    attempt.refundState === "required" ||
    (!cancelled && isOwedBackByStaffCancellation(attempt));
  const awaited = owed ? getAwaitedRefund(attempt) : 0;
  return {
    currency: attempt.currency,
    exponent: attempt.amountExponent,
    paid: attempt.amountValue,
    returned: attempt.refundedAmountValue ?? 0,
    toReturn: dropped ? 0 : awaited,
    dropped: dropped ? awaited : 0,
  };
};

const toTransferReceipt = (
  {
    amount: { exponent, value },
    currency,
    owedWhenCancelled,
    owedWhenStanding,
    refunded,
  }: ExtraTransfer,
  cancelled: boolean
): Receipt => {
  const owed = cancelled ? owedWhenStanding : owedWhenCancelled;
  return {
    currency,
    exponent,
    paid: value,
    returned: refunded ? value : 0,
    toReturn: owed ? value : 0,
    dropped: !owed && owedWhenCancelled ? value : 0,
  };
};

/**
 * What came in, went back and still has to go back, per currency; empty when
 * nothing came in.
 */
const getReservationPaymentAmounts = (
  {
    attempts,
    transfers,
  }: {
    readonly attempts: readonly PricedAttempt[];
    readonly transfers: readonly ExtraTransfer[];
  },
  { cancelled }: { readonly cancelled: boolean }
): ReservationPaymentAmounts => {
  const receipts = [
    ...attempts
      .filter(
        ({ provider, state }) => provider !== "internal" && state === "paid"
      )
      .map((attempt) => toAttemptReceipt(attempt, cancelled)),
    ...transfers.map((transfer) => toTransferReceipt(transfer, cancelled)),
  ];
  return [...Map.groupBy(receipts, ({ currency }) => currency)].map(
    ([currency, received]) => {
      const exponent = Math.max(...received.map((receipt) => receipt.exponent));
      const sum = (field: "paid" | "returned" | "toReturn" | "dropped") => ({
        value: received.reduce(
          (total, receipt) =>
            total + receipt[field] * 10 ** (exponent - receipt.exponent),
          0
        ),
        exponent,
        currency,
      });
      return {
        paid: sum("paid"),
        returned: sum("returned"),
        toReturn: sum("toReturn"),
        dropped: sum("dropped"),
      };
    }
  );
};

/** A transfer's amount; Fio's own decimal text holds a foreign one. */
const getTransferAmount = ({
  amountValue,
  currency,
  decimalAmount,
}: {
  readonly amountValue: number | null;
  readonly currency: string;
  readonly decimalAmount: string | null;
}): ExtraTransfer["amount"] => {
  const exponent = findWorkspaceCurrencyDefinition(currency)?.exponent ?? 2;
  if (amountValue !== null) return { value: amountValue, exponent };
  const amount = BigDecimal.normalize(
    BigDecimal.fromStringUnsafe(decimalAmount ?? "0")
  );
  const scale = Math.max(exponent, amount.scale);
  return {
    value: Number(BigDecimal.scale(amount, scale).value),
    exponent: scale,
  };
};

/**
 * Reads what the booking's payments and bank transfers brought in and what
 * is owed back of them. An attempt counts the transfer that paid it, so only
 * the other transfers are added.
 */
const readReservationPaymentAmounts = Effect.fn(
  "readReservationPaymentAmounts"
)(function* (
  db: WorkspaceDatabaseClient,
  {
    activePaymentAttemptId,
    id,
  }: Pick<WorkspaceReservationRow, "activePaymentAttemptId" | "id">,
  { cancelled }: { readonly cancelled: boolean }
) {
  const rows = yield* db
    .select({
      amountExponent: paymentAttempts.amountExponent,
      amountValue: paymentAttempts.amountValue,
      currency: paymentAttempts.currency,
      droppedByRestore: isRefundDroppedByRestore(activePaymentAttemptId),
      id: paymentAttempts.id,
      movementId: paymentAttempts.lastProviderOperationId,
      pendingRecovery: {
        id: latePaymentRecoveries.paymentAttemptId,
        movementId: latePaymentRecoveries.providerOperationId,
      },
      provider: paymentAttempts.provider,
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
    .orderBy(asc(paymentAttempts.createdAt), asc(paymentAttempts.id));
  const attempts = rows.map(({ pendingRecovery, ...attempt }) =>
    // A staff cancellation settles a late payment still waiting as a refund.
    pendingRecovery && !cancelled
      ? {
          ...attempt,
          movementId: pendingRecovery.movementId,
          state: "paid" as const,
          refundState: "required" as const,
        }
      : attempt
  );
  const transfers = yield* db
    .select({
      amountValue: fioPaymentSettlements.amountValue,
      currency: fioPaymentSettlements.currency,
      decimalAmount: fioPaymentSettlements.decimalAmount,
      disposition: fioPaymentSettlements.disposition,
      movementId: fioPaymentSettlements.movementId,
      owedWhenCancelled: sql<boolean>`coalesce(${pendingFioRefund(sql`true`)}, false)`,
      owedWhenStanding: sql<boolean>`coalesce(${pendingFioRefund(sql`false`)}, false)`,
      paymentAttemptId: fioPaymentSettlements.paymentAttemptId,
    })
    .from(fioPaymentSettlements)
    .where(
      and(
        // A reservation and its order share one ID.
        sql`${fioPaymentSettlements.orderId} = ${id}`,
        incomingCredit
      )
    )
    .orderBy(asc(fioPaymentSettlements.id));
  const isCountedByItsAttempt = ({
    disposition,
    movementId,
    paymentAttemptId,
  }: (typeof transfers)[number]) =>
    attempts.some(
      (attempt) =>
        attempt.id === paymentAttemptId &&
        attempt.state === "paid" &&
        (disposition === "winner" || attempt.movementId === movementId)
    );
  return getReservationPaymentAmounts(
    {
      attempts,
      transfers: transfers
        .filter((transfer) => !isCountedByItsAttempt(transfer))
        .map((transfer) => ({
          amount: getTransferAmount(transfer),
          currency: transfer.currency,
          owedWhenCancelled: transfer.owedWhenCancelled,
          owedWhenStanding: transfer.owedWhenStanding,
          refunded: transfer.disposition === "refunded",
        })),
    },
    { cancelled }
  );
});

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
 * booking, what a restore leaves owed and what it drops. Only shown to staff
 * before they confirm; neither change reads it.
 */
export const readReservationPaymentFacts = Effect.fn(
  "readReservationPaymentFacts"
)(function* (db: WorkspaceDatabaseClient, input: ReservationPaymentFactsInput) {
  const { passId, paymentState, reservationState } = input.reservation;
  const amounts = yield* readReservationPaymentAmounts(db, input.reservation, {
    cancelled: reservationState === "cancelled",
  });
  const passEntry = yield* readPassEntryOutcome(db, input);
  const getFunding = () => {
    if (amounts.length > 0) return "paid";
    if (passId || passEntry) return "pass";
    return paymentState === "paid" ? "free" : "unpaid";
  };
  return {
    funding: getFunding(),
    amounts,
    passEntry,
  } satisfies AdministrationReservationPaymentFacts;
});

/**
 * How long a booking waits for its payment to be shown beside it: long enough
 * for a cold server's first read, well within one statement's timeout.
 */
const paymentFactsDeadline = "3 seconds";

/**
 * The payment facts for a booking's own page, which opens without them: a
 * failed or slow read answers `unavailable`, never an amount.
 */
export const readReservationPaymentFactsOrUnavailable = Effect.fn(
  "readReservationPaymentFactsOrUnavailable"
)((db: WorkspaceDatabaseClient, input: ReservationPaymentFactsInput) =>
  readReservationPaymentFacts(db, input).pipe(
    Effect.timeout(paymentFactsDeadline),
    Effect.catchCause((cause) =>
      Effect.logWarning("Reservation payment facts unavailable", {
        cause: censorLogValue(cause),
        workspaceReservationId: input.reservation.id,
      }).pipe(
        Effect.as({
          funding: "unavailable",
          amounts: [],
          passEntry: null,
        } satisfies AdministrationReservationPaymentFacts)
      )
    )
  )
);
