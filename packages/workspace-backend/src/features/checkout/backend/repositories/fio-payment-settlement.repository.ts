import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type {
  OrderId,
  OrderKind,
} from "@deskohub/workspace-domain/features/order/order";
import {
  and,
  desc,
  eq,
  exists,
  getColumns,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  type SQL,
  sql,
} from "drizzle-orm";
import { QueryBuilder } from "drizzle-orm/pg-core";
import { Context, Effect, Layer } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../../db/database.service";
import {
  latePaymentRecoveries,
  orders,
  paymentAttempts,
  workspaceReservations,
} from "../../../../db/schema";
import {
  type FioPaymentSettlement,
  type FioSettlementDisposition,
  fioPaymentSettlements,
} from "../../../../db/schema/fio-payment-settlements";
import type { DatabaseQueryError } from "../../../../db/sql-constraint";

type NewSettlement = Omit<
  typeof fioPaymentSettlements.$inferInsert,
  "id" | "refundedAt"
>;

export type FioAccountSettlementPage = {
  readonly accountKey: string;
  readonly beforeId?: string;
  readonly unlinkedOnly?: boolean;
};

export type FioStaffSettlement = FioPaymentSettlement & {
  readonly refundTargetValue: number | null;
  /** Staff can record that they sent the transfer back. */
  readonly canRecordRefund: boolean;
  /** What the transfer's order bought, or null for one without an order. */
  readonly orderKind: OrderKind | null;
  /**
   * Its late-payment recovery couldn't tell what happened to the booking, so
   * Dotypos may hold the original booking, a replacement or both.
   */
  readonly recoveryNeededReview: boolean;
};

/**
 * Money came in. Foreign receipts retain Fio's decimal text. Check the sign
 * and nonzero digits without rounding a fractional credit or accepting
 * negative zero.
 */
const incomingCredit = or(
  gt(fioPaymentSettlements.amountValue, 0),
  sql`${fioPaymentSettlements.decimalAmount} ~ '^[0-9]+([.][0-9]+)?$'
    and ${fioPaymentSettlements.decimalAmount} ~ '[1-9]'`
);

const reservationEnded = inArray(workspaceReservations.reservationState, [
  "cancelled",
  "hold_expired",
]);

/**
 * A received transfer staff still have to send back. One whose late-payment
 * recovery needs a review is owed once its reservation no longer stands.
 * Until then staff cancel the reservation first, as they do for an accepted
 * payment.
 */
const pendingFioRefund = (transferReservationEnded: SQL) =>
  and(
    isNotNull(fioPaymentSettlements.orderId),
    incomingCredit,
    or(
      eq(fioPaymentSettlements.disposition, "refund_required"),
      and(
        eq(fioPaymentSettlements.disposition, "review_required"),
        transferReservationEnded
      ),
      and(
        eq(fioPaymentSettlements.disposition, "discrepancy"),
        inArray(fioPaymentSettlements.discrepancyReason, [
          "amount_mismatch",
          "currency_mismatch",
        ])
      )
    )
  );

/**
 * Transfers staff still have to send back. It reads every ended reservation
 * once, which suits a query that searches the transfers.
 */
export const pendingFioRefundCondition = pendingFioRefund(
  inArray(
    fioPaymentSettlements.orderId,
    new QueryBuilder()
      .select({ id: sql<OrderId>`${workspaceReservations.id}` })
      .from(workspaceReservations)
      .where(reservationEnded)
  )
);

/**
 * The same rule for transfers a query already found by key. It looks each
 * one's reservation up by key too, so it can run in a subquery per row.
 */
export const pendingFioRefundOfFoundTransfer = pendingFioRefund(
  exists(
    new QueryBuilder()
      .select({ found: sql`1` })
      .from(workspaceReservations)
      .where(
        and(
          eq(workspaceReservations.id, fioPaymentSettlements.orderId),
          reservationEnded
        )
      )
  )
);

/**
 * A received transfer whose return staff can record: one they owe, or one
 * that belongs to no order. Staff may keep the latter, so nothing asks them
 * to return it, but a return that isn't recorded could be made twice.
 */
const recordableFioRefundCondition = or(
  pendingFioRefundCondition,
  and(
    isNull(fioPaymentSettlements.orderId),
    eq(fioPaymentSettlements.disposition, "discrepancy"),
    incomingCredit
  )
);

/**
 * Gives the Fio receipt a late-payment recovery settled its outcome, in the
 * settling transaction.
 */
export const resolveFioRecoverySettlement = Effect.fn(
  "fioPaymentSettlements.resolveRecovery"
)(function* (input: {
  readonly paymentAttemptId: PaymentAttemptId;
  readonly movementId: string;
  readonly disposition: Extract<
    FioSettlementDisposition,
    "winner" | "refund_required" | "review_required"
  >;
}) {
  const { db } = yield* WorkspaceTransaction;
  yield* db
    .update(fioPaymentSettlements)
    .set({ disposition: input.disposition })
    .where(
      and(
        eq(fioPaymentSettlements.paymentAttemptId, input.paymentAttemptId),
        eq(fioPaymentSettlements.movementId, input.movementId),
        eq(fioPaymentSettlements.disposition, "recovery_pending")
      )
    );
});

interface IFioPaymentSettlementRepository {
  readonly claimMovement: (
    input: NewSettlement
  ) => Effect.Effect<
    { readonly settlement: FioPaymentSettlement; readonly inserted: boolean },
    DatabaseQueryError,
    WorkspaceTransaction
  >;
  readonly settleExactCredit: (input: {
    readonly settlementId: string;
    readonly orderId: OrderId;
    readonly paymentAttemptId: PaymentAttemptId;
    readonly disposition: "winner" | "recovery_pending" | "refund_required";
  }) => Effect.Effect<
    FioPaymentSettlement,
    DatabaseQueryError,
    WorkspaceTransaction
  >;
  readonly listForAccount: (
    input: FioAccountSettlementPage
  ) => Effect.Effect<readonly FioPaymentSettlement[], DatabaseQueryError>;
  readonly listPendingDispatch: (input: {
    readonly accountKey: string;
    readonly beforeId?: string | undefined;
  }) => Effect.Effect<readonly FioPaymentSettlement[], DatabaseQueryError>;
  readonly listForStaff: (input: {
    readonly kind: "unmatched" | "refund_required";
    readonly beforeId?: string;
  }) => Effect.Effect<readonly FioStaffSettlement[], DatabaseQueryError>;
  readonly listForOrder: (
    orderId: OrderId
  ) => Effect.Effect<readonly FioStaffSettlement[], DatabaseQueryError>;
  readonly markManualRefunded: (
    settlementId: string,
    refundedAt: Temporal.Instant
  ) => Effect.Effect<FioPaymentSettlement | null, DatabaseQueryError>;
}

export class FioPaymentSettlementRepository extends Context.Service<
  FioPaymentSettlementRepository,
  IFioPaymentSettlementRepository
>()("FioPaymentSettlementRepository") {
  static Default = Layer.effect(
    this,
    Effect.gen(function* () {
      const { db, transaction } = yield* WorkspaceDatabase;
      // A partial target belongs to the receipt that paid the attempt.
      // Other movements on the same attempt still owe their full amount.
      const selectStaffSettlements = () =>
        db
          .select({
            ...getColumns(fioPaymentSettlements),
            disposition: sql<FioSettlementDisposition>`case
              when ${pendingFioRefundCondition} then 'refund_required'
              else ${fioPaymentSettlements.disposition} end`,
            // Only discrepancies can store a reason. After completion the
            // original QR quote and the receipt still explain the mismatch.
            discrepancyReason: sql<
              FioPaymentSettlement["discrepancyReason"]
            >`case
              when ${fioPaymentSettlements.disposition} <> 'refunded'
                then ${fioPaymentSettlements.discrepancyReason}
              when ${fioPaymentSettlements.currency} <> ${paymentAttempts.currency}
                then 'currency_mismatch'
              when ${fioPaymentSettlements.amountValue} <> ${paymentAttempts.amountValue}
                or ${paymentAttempts.amountExponent} <> 2 then 'amount_mismatch'
              end`,
            refundTargetValue: sql<number | null>`case
              when ${fioPaymentSettlements.disposition} = 'refund_required'
                and ${paymentAttempts.state} = 'paid'
                and ${paymentAttempts.refundState} = 'required'
                and ${paymentAttempts.lastProviderOperationId} = ${fioPaymentSettlements.movementId}
              then ${paymentAttempts.refundTargetValue} end`,
            canRecordRefund: sql<boolean>`coalesce(${recordableFioRefundCondition}, false)`,
            orderKind: orders.kind,
            recoveryNeededReview: sql<boolean>`${latePaymentRecoveries.paymentAttemptId} is not null`,
          })
          .from(fioPaymentSettlements)
          .leftJoin(
            paymentAttempts,
            and(
              eq(paymentAttempts.id, fioPaymentSettlements.paymentAttemptId),
              eq(paymentAttempts.provider, "fio")
            )
          )
          .leftJoin(orders, eq(orders.id, fioPaymentSettlements.orderId))
          .leftJoin(
            latePaymentRecoveries,
            and(
              eq(
                latePaymentRecoveries.paymentAttemptId,
                fioPaymentSettlements.paymentAttemptId
              ),
              eq(
                latePaymentRecoveries.providerOperationId,
                fioPaymentSettlements.movementId
              ),
              eq(latePaymentRecoveries.state, "review_required")
            )
          );

      return FioPaymentSettlementRepository.of({
        claimMovement: Effect.fn("fioPaymentSettlements.claimMovement")(
          function* (input) {
            const { db } = yield* WorkspaceTransaction;
            const [inserted] = yield* db
              .insert(fioPaymentSettlements)
              .values(input)
              .onConflictDoNothing({
                target: [
                  fioPaymentSettlements.accountKey,
                  fioPaymentSettlements.movementId,
                ],
              })
              .returning();
            if (inserted) return { settlement: inserted, inserted: true };

            const [existing] = yield* db
              .select()
              .from(fioPaymentSettlements)
              .where(
                and(
                  eq(fioPaymentSettlements.accountKey, input.accountKey),
                  eq(fioPaymentSettlements.movementId, input.movementId)
                )
              );
            if (!existing)
              return yield* Effect.die(
                new Error("Fio movement claim disappeared.")
              );
            return { settlement: existing, inserted: false };
          }
        ),
        settleExactCredit: Effect.fn("fioPaymentSettlements.settleExactCredit")(
          function* ({ settlementId, orderId, paymentAttemptId, disposition }) {
            const { db } = yield* WorkspaceTransaction;
            const [settlement] = yield* db
              .update(fioPaymentSettlements)
              .set({
                orderId,
                paymentAttemptId,
                disposition,
                discrepancyReason: null,
              })
              .where(eq(fioPaymentSettlements.id, settlementId))
              .returning();
            if (!settlement)
              return yield* Effect.die(
                new Error("Claimed Fio movement disappeared.")
              );
            return settlement;
          }
        ),
        listForAccount: ({ accountKey, beforeId, unlinkedOnly }) =>
          db
            .select()
            .from(fioPaymentSettlements)
            .where(
              and(
                eq(fioPaymentSettlements.accountKey, accountKey),
                beforeId === undefined
                  ? undefined
                  : lt(fioPaymentSettlements.id, beforeId),
                unlinkedOnly
                  ? and(
                      isNull(fioPaymentSettlements.orderId),
                      eq(fioPaymentSettlements.disposition, "discrepancy")
                    )
                  : undefined
              )
            )
            .orderBy(desc(fioPaymentSettlements.id))
            .limit(100),
        listPendingDispatch: ({ accountKey, beforeId }) =>
          db
            .select({ settlement: fioPaymentSettlements })
            .from(fioPaymentSettlements)
            .innerJoin(orders, eq(orders.id, fioPaymentSettlements.orderId))
            .innerJoin(
              workspaceReservations,
              eq(workspaceReservations.id, orders.id)
            )
            .leftJoin(
              latePaymentRecoveries,
              eq(
                latePaymentRecoveries.paymentAttemptId,
                fioPaymentSettlements.paymentAttemptId
              )
            )
            .where(
              and(
                eq(fioPaymentSettlements.accountKey, accountKey),
                beforeId === undefined
                  ? undefined
                  : lt(fioPaymentSettlements.id, beforeId),
                or(
                  and(
                    eq(fioPaymentSettlements.disposition, "winner"),
                    eq(
                      orders.activePaymentAttemptId,
                      fioPaymentSettlements.paymentAttemptId
                    ),
                    eq(orders.paymentState, "paid"),
                    inArray(orders.fulfillmentState, [
                      "not_started",
                      "processing",
                    ]),
                    inArray(workspaceReservations.reservationState, [
                      "held",
                      "confirmed",
                    ])
                  ),
                  and(
                    eq(fioPaymentSettlements.disposition, "recovery_pending"),
                    // A run that died leaves its recovery processing after
                    // its message expired. The queue drops a duplicate, and
                    // the claim waits out a run that is still working.
                    inArray(latePaymentRecoveries.state, [
                      "pending",
                      "processing",
                    ]),
                    eq(
                      latePaymentRecoveries.providerOperationId,
                      fioPaymentSettlements.movementId
                    )
                  )
                )
              )
            )
            .orderBy(desc(fioPaymentSettlements.id))
            .limit(100)
            .pipe(
              Effect.map((rows) => rows.map(({ settlement }) => settlement))
            ),
        listForStaff: ({ kind, beforeId }) =>
          selectStaffSettlements()
            .where(
              and(
                // A returned one stays listed, so nobody returns it again.
                kind === "unmatched"
                  ? isNull(fioPaymentSettlements.orderId)
                  : pendingFioRefundCondition,
                beforeId === undefined
                  ? undefined
                  : lt(fioPaymentSettlements.id, beforeId)
              )
            )
            .orderBy(desc(fioPaymentSettlements.id))
            .limit(100),
        listForOrder: (orderId) =>
          selectStaffSettlements()
            .where(eq(fioPaymentSettlements.orderId, orderId))
            .orderBy(desc(fioPaymentSettlements.id)),
        markManualRefunded: Effect.fn(
          "fioPaymentSettlements.markManualRefunded"
        )(function* (settlementId, refundedAt) {
          return yield* transaction(
            Effect.gen(function* () {
              const findSettlement = () =>
                db
                  .select()
                  .from(fioPaymentSettlements)
                  .where(eq(fioPaymentSettlements.id, settlementId))
                  .limit(1);
              const [settlement] = yield* findSettlement();
              if (settlement?.disposition === "refunded") return settlement;
              if (!settlement) return null;

              // Cancellation and restoration update the attempt before its
              // evidence. Keep that lock order while recording a manual refund.
              const [attempt] =
                settlement.disposition !== "discrepancy" &&
                settlement.paymentAttemptId
                  ? yield* db
                      .select()
                      .from(paymentAttempts)
                      .where(
                        and(
                          eq(paymentAttempts.id, settlement.paymentAttemptId),
                          eq(paymentAttempts.provider, "fio"),
                          eq(paymentAttempts.state, "paid")
                        )
                      )
                      .limit(1)
                      .for("update")
                  : [];
              const [updated] = yield* db
                .update(fioPaymentSettlements)
                .set({
                  disposition: "refunded",
                  discrepancyReason: null,
                  refundedAt,
                })
                .where(
                  and(
                    eq(fioPaymentSettlements.id, settlementId),
                    // Read again under the attempt's lock: a cancellation
                    // or restoration may have moved it meanwhile.
                    recordableFioRefundCondition
                  )
                )
                .returning();

              if (!updated) {
                const [current] = yield* findSettlement();
                return current?.disposition === "refunded" ? current : null;
              }

              // The attempt of a reviewed payment may never have been marked
              // for a refund.
              if (
                attempt &&
                attempt.refundState !== "refunded" &&
                attempt.lastProviderOperationId === updated.movementId
              ) {
                yield* db
                  .update(paymentAttempts)
                  .set({
                    refundState: "refunded",
                    refundedAt,
                    refundedAmountValue: sql`coalesce(${paymentAttempts.refundTargetValue}, ${paymentAttempts.amountValue})`,
                    updatedAt: refundedAt,
                  })
                  .where(eq(paymentAttempts.id, attempt.id));
              }
              return updated;
            })
          );
        }),
      });
    })
  );
}
