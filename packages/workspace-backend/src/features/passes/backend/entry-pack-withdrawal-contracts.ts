import type { DotyposReservationId } from "@deskohub/dotypos";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { getConsumerWithdrawalPeriodCutoff } from "@deskohub/workspace-domain/features/legal/early-performance";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getEntryPackWithdrawalRefund } from "@deskohub/workspace-domain/features/passes/pass";
import type {
  EntryPackSize,
  PassTier,
} from "@deskohub/workspace-domain/features/passes/pass-offer";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type {
  WithdrawalAssessment,
  WithdrawalRefundBasis,
} from "@deskohub/workspace-domain/features/withdrawal/withdrawal-assessment";
import { currencyCZK } from "@deskohub/workspace-domain/shared/money/currencies";
import {
  type Money,
  sameMoneyUnit,
} from "@deskohub/workspace-domain/shared/money/money";
import {
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, lte } from "drizzle-orm";
import { Context, Effect, Layer, Option } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
  WorkspaceTransaction,
} from "../../../db/database.service";
import {
  passEntryClaims,
  passPurchases,
  reservationAccessGrants,
  workspaceReservations,
} from "../../../db/schema";
import { AccountingDocumentSnapshots } from "../../accounting/accounting-document-snapshots";
import { ReservationBookingDetails } from "../../reservation/backend/reservation-booking-details";
import { releaseWithdrawnPromotions } from "../../withdrawal/backend/withdrawn-promotions";
import {
  type ContractWithdrawalRecorder,
  type WithdrawableContract,
  type WithdrawableContractReader,
  WithdrawableContractUnavailableError,
  WithdrawalContractChangedError,
} from "../../withdrawal/withdrawable-contract";
import { getPassWithdrawalLabel } from "./pass-withdrawal-label";
import {
  decodePassWithdrawalOrderId,
  lockPassOrderForWithdrawal,
  markPassWithdrawalRefund,
  paidPassAmount,
  readPaidPassForWithdrawal,
  readPassEarlyPerformanceConsent,
  sameRefundBasis,
} from "./pass-withdrawal-payment";

type EntryPackBookingInterval = {
  readonly reservationId: WorkspaceReservationId;
  readonly dotyposReservationId: DotyposReservationId;
  readonly interval: {
    readonly startsAt: Temporal.Instant;
    readonly endsAt: Temporal.Instant;
  };
};

const kind = "entry-pack" as const;
const workspaceDay = (instant: Temporal.Instant) =>
  plainDateStringSchema.make(getWorkspaceDate(instant).toString());

const readConsumedEntries = (
  db: WorkspaceDatabaseClient,
  passId: OrderId,
  through?: PlainDate
) =>
  db
    .select({
      reservationId: passEntryClaims.reservationId,
      dotyposReservationId: workspaceReservations.dotyposReservationId,
      date: passEntryClaims.date,
      cancelledAt: workspaceReservations.reservationCancelledAt,
      startsAt: reservationAccessGrants.accessStartsAt,
      endsAt: reservationAccessGrants.accessEndsAt,
    })
    .from(passEntryClaims)
    .innerJoin(
      workspaceReservations,
      eq(workspaceReservations.id, passEntryClaims.reservationId)
    )
    .leftJoin(
      reservationAccessGrants,
      eq(
        reservationAccessGrants.workspaceReservationId,
        passEntryClaims.reservationId
      )
    )
    .where(
      and(
        eq(passEntryClaims.passId, passId),
        eq(passEntryClaims.status, "consumed"),
        through && lte(passEntryClaims.date, through)
      )
    );

type ConsumedEntry = Effect.Success<
  ReturnType<typeof readConsumedEntries>
>[number];
type BookingInterval = EntryPackBookingInterval["interval"];

const bookingInterval = (
  entry: ConsumedEntry,
  observations: readonly EntryPackBookingInterval[]
): BookingInterval | undefined => {
  if (entry.startsAt && entry.endsAt) {
    return { startsAt: entry.startsAt, endsAt: entry.endsAt };
  }
  return observations.find(
    (observed) =>
      observed.reservationId === entry.reservationId &&
      observed.dotyposReservationId === entry.dotyposReservationId
  )?.interval;
};

const assessEntryPackWithdrawal = ({
  pack,
  paid,
  now,
  consumedEntries,
  bookingIntervals,
  earlyPerformanceConsent,
}: {
  readonly pack: {
    readonly entryCount: EntryPackSize;
    readonly tier: PassTier;
    readonly buyerConfirmationDeliveredAt: Temporal.Instant | null;
  };
  readonly paid: Money;
  readonly now: Temporal.Instant;
  readonly consumedEntries: readonly ConsumedEntry[];
  readonly bookingIntervals: readonly EntryPackBookingInterval[];
  readonly earlyPerformanceConsent: boolean;
}): WithdrawalAssessment => {
  const delivery = pack.buyerConfirmationDeliveredAt;
  if (!delivery || Temporal.Instant.compare(delivery, now) > 0) {
    return { withdrawable: false, reason: "not_withdrawable" };
  }
  const periodEndsAt = getConsumerWithdrawalPeriodCutoff(delivery);
  if (Temporal.Instant.compare(now, periodEndsAt) >= 0) {
    return { withdrawable: false, reason: "period_ended" };
  }
  const today = workspaceDay(now);
  const usedEntries: BookingInterval[] = [];
  if (earlyPerformanceConsent) {
    for (const entry of consumedEntries) {
      if (entry.date > today) continue;
      const interval = bookingInterval(entry, bookingIntervals);
      if (!interval) return { withdrawable: false, reason: "not_withdrawable" };
      // A pre-start cancellation can leave the original claim consumed.
      if (
        !entry.cancelledAt ||
        Temporal.Instant.compare(entry.cancelledAt, interval.startsAt) >= 0
      ) {
        usedEntries.push(interval);
      }
    }
  }
  if (!earlyPerformanceConsent || usedEntries.length === 0) {
    return {
      withdrawable: true,
      refundAmount: paid,
      refundBasis: { kind: "full" },
      periodEndsAt,
    };
  }

  const unusedEntries = pack.entryCount - usedEntries.length;
  if (
    unusedEntries < 0 ||
    (unusedEntries === 0 &&
      usedEntries.every(
        ({ endsAt }) => Temporal.Instant.compare(now, endsAt) >= 0
      ))
  ) {
    return { withdrawable: false, reason: "performance_started" };
  }
  return {
    withdrawable: true,
    refundAmount: getEntryPackWithdrawalRefund({
      paid,
      size: pack.entryCount,
      unusedEntries,
    }),
    refundBasis: {
      kind: "partial",
      unit: "entry",
      unstarted: unusedEntries,
      total: pack.entryCount,
    },
    periodEndsAt,
  };
};

const sameMoney = (left: Money, right: Money) =>
  sameMoneyUnit(left, right) && left.value === right.value;

/** Spend and withdrawal both serialize on the pack row. */
const recordEntryPackWithdrawal = Effect.fn("recordEntryPackWithdrawal")(
  function* (input: {
    readonly orderId: OrderId;
    readonly accountId: CustomerAccountId;
    readonly submittedAt: Temporal.Instant;
    readonly paidAmount: Money;
    readonly refundAmount: Money;
    readonly refundBasis: WithdrawalRefundBasis;
    readonly bookingIntervals?: readonly EntryPackBookingInterval[];
  }) {
    const { db } = yield* WorkspaceTransaction;
    const [pack] = yield* readPaidPassForWithdrawal(
      db,
      input.orderId,
      input.accountId,
      kind
    ).for("no key update", { of: passPurchases });
    if (
      !pack?.entryCount ||
      (pack.status !== "active" && pack.status !== "depleted")
    ) {
      return;
    }

    const paid = paidPassAmount(pack);
    if (
      !sameMoneyUnit(paid, currencyCZK(0)) ||
      !sameMoney(paid, input.paidAmount)
    )
      return;
    const earlyPerformanceConsent = yield* readPassEarlyPerformanceConsent(
      db,
      input.orderId
    );
    if (earlyPerformanceConsent === undefined) return;
    const consumedEntries = yield* readConsumedEntries(
      db,
      input.orderId,
      workspaceDay(input.submittedAt)
    );
    const assessment = assessEntryPackWithdrawal({
      pack: { ...pack, entryCount: pack.entryCount },
      paid,
      now: input.submittedAt,
      consumedEntries,
      bookingIntervals: input.bookingIntervals ?? [],
      earlyPerformanceConsent,
    });
    if (
      !assessment.withdrawable ||
      !sameMoney(assessment.refundAmount, input.refundAmount) ||
      !sameRefundBasis(assessment.refundBasis, input.refundBasis)
    ) {
      return;
    }
    yield* db
      .update(passPurchases)
      .set({ status: "withdrawn" })
      .where(eq(passPurchases.id, input.orderId));
    yield* markPassWithdrawalRefund(
      pack.attemptId,
      assessment.refundAmount,
      input.submittedAt
    );
    if (assessment.refundBasis.kind === "full") {
      yield* releaseWithdrawnPromotions({
        paymentAttemptId: pack.attemptId,
        releasedAt: input.submittedAt,
      });
    }
    return assessment.periodEndsAt;
  }
);

/**
 * Locks an Entry pack order inside the withdrawal recording transaction before
 * checking the ledger, then verifies the pack terms and commits its withdrawal
 * state.
 */
export const prepareEntryPackWithdrawal = (
  contractId: string,
  bookingIntervals?: readonly EntryPackBookingInterval[]
): ContractWithdrawalRecorder =>
  Effect.fnUntraced(function* (commitment) {
    const passOrderId = yield* lockPassOrderForWithdrawal(contractId);
    return Effect.gen(function* () {
      if (!passOrderId) {
        return yield* new WithdrawalContractChangedError();
      }
      const periodEndsAt = yield* recordEntryPackWithdrawal({
        orderId: passOrderId,
        accountId: commitment.accountId,
        submittedAt: commitment.submittedAt,
        paidAmount: commitment.paidAmount,
        refundAmount: commitment.refundAmount,
        refundBasis: commitment.refundBasis,
        bookingIntervals,
      });
      if (!periodEndsAt) {
        return yield* new WithdrawalContractChangedError();
      }
      return periodEndsAt;
    });
  });

/** Reads Entry packs for a withdrawal; cancelling one stays with the website. */
export class EntryPackWithdrawalContracts extends Context.Service<
  EntryPackWithdrawalContracts,
  WithdrawableContractReader
>()("@deskohub/workspace-backend/passes/EntryPackWithdrawalContracts") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db } = yield* WorkspaceDatabase;
      const snapshots = yield* AccountingDocumentSnapshots;
      const reservationDetails = yield* ReservationBookingDetails;
      return {
        kind,
        recordingSectionOptions: (contractId) => {
          const passPurchaseOrderId = Option.getOrUndefined(
            decodePassWithdrawalOrderId(contractId)
          );
          return passPurchaseOrderId ? { passPurchaseOrderId } : undefined;
        },
        find: Effect.fn("EntryPackWithdrawals.find")(
          function* ({ contractId, accountId, locale, assessedAt }) {
            const id = decodePassWithdrawalOrderId(contractId);
            if (Option.isNone(id)) return Option.none();
            const [pack] = yield* readPaidPassForWithdrawal(
              db,
              id.value,
              accountId,
              kind
            );
            if (!pack?.entryCount) return Option.none();
            const entryCount = pack.entryCount;
            const paid = paidPassAmount(pack);
            if (!sameMoneyUnit(paid, currencyCZK(0))) return Option.none();
            const snapshot = yield* snapshots.findPassPurchase(pack.attemptId);
            if (
              snapshot?.orderId !== id.value ||
              snapshot.product.kind !== kind
            ) {
              return Option.none();
            }
            const earlyPerformanceConsent =
              yield* readPassEarlyPerformanceConsent(db, id.value);
            if (earlyPerformanceConsent === undefined) return Option.none();
            // Capture the claims once. The quote and submission assess the
            // date at their own instant, and recording rechecks under lock.
            const consumed = yield* readConsumedEntries(
              db,
              id.value,
              assessedAt ? workspaceDay(assessedAt) : undefined
            );
            const bookingIntervals: EntryPackBookingInterval[] = [];
            if (
              earlyPerformanceConsent &&
              pack.buyerConfirmationDeliveredAt &&
              snapshot.billing.purpose !== "business" &&
              (pack.status === "active" || pack.status === "depleted")
            ) {
              for (const entry of consumed) {
                if (bookingInterval(entry, bookingIntervals)) continue;
                const details = yield* reservationDetails.get(
                  entry.reservationId
                );
                bookingIntervals.push({
                  reservationId: entry.reservationId,
                  dotyposReservationId: details.dotyposReservationId,
                  interval: {
                    startsAt: details.reservedFrom,
                    endsAt: details.reservedUntil,
                  },
                });
              }
            }
            return Option.some<WithdrawableContract>({
              ref: { kind, id: id.value },
              label: getPassWithdrawalLabel(pack, locale),
              paidAmount: paid,
              assess: (now) => {
                if (pack.status !== "active" && pack.status !== "depleted") {
                  return { withdrawable: false, reason: "not_withdrawable" };
                }
                if (snapshot.billing.purpose === "business") {
                  return { withdrawable: false, reason: "business_purpose" };
                }
                return assessEntryPackWithdrawal({
                  pack: { ...pack, entryCount },
                  paid,
                  now,
                  consumedEntries: consumed,
                  bookingIntervals,
                  earlyPerformanceConsent,
                });
              },
              prepareWithdrawal: prepareEntryPackWithdrawal(
                id.value,
                bookingIntervals
              ),
            });
          },
          Effect.mapError(
            (cause) =>
              new WithdrawableContractUnavailableError({
                kind,
                message: "The Entry pack could not be read for a withdrawal.",
                cause,
              })
          )
        ),
      };
    })
  );
}
