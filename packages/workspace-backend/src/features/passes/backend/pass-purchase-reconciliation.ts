import { providerOrderAbandonmentTimeoutMinutes } from "@deskohub/workspace-domain/features/checkout/provider-order-abandonment";
import { endedUnpaidPaymentStates } from "@deskohub/workspace-domain/features/order/order";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  asc,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  notInArray,
  or,
  sql,
} from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  entryPackGiftInvitations,
  orders,
  passPurchases,
  paymentAttempts,
  unlimitedAutoRenewalAuthorizations,
  workspaceReservations,
} from "../../../db/schema";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import { LatePaymentMoneyService } from "../../checkout/backend/payment/late-payment-money.service";
import { OrderPaymentHandlers } from "../../checkout/backend/payment/order-payment-handlers.service";
import { PaymentProviders } from "../../checkout/backend/payment/payment-provider";
import { PaymentRefundService } from "../../checkout/backend/payment/payment-refund.service";
import { ProviderPaymentFinalizationService } from "../../checkout/backend/payment/provider-payment-finalization.service";
import {
  isProviderPaymentAttempt,
  toPaymentAttempt,
} from "../../checkout/backend/repositories/payment-attempt.repository";
import { hasUnsettledNotification } from "../../checkout/backend/repositories/unsettled-payment-notification";
import { OpenSpaceTableMoves } from "../../team-table/backend/open-space-table-moves";
import { reconcileTeamTableHolds } from "../../team-table/backend/reconcile-team-table-holds";
import { reconcilePassChanges } from "../admin/complete-pass-change";
import { entryPackGiftInvitationDue } from "./entry-pack-gift";
import {
  requireFullPassRefund,
  settlePassPurchase,
} from "./entry-pack-settlement";
import { hasPendingPassChange } from "./pass-administration-pending";
import { checkPassPayment, isEndedPaymentCheckDue } from "./pass-payment-check";
import { unfinishedPassFulfillmentStates } from "./unfinished-pass-purchase";
import { PassDayMoves } from "./unlimited-pass-day-moves";
import { releaseUnlimitedPassDays } from "./unlimited-pass-holds";

/** Retries paid fulfillment and resolves abandoned attempts from provider facts. */
export const reconcilePassPurchases = Effect.fn("reconcilePassPurchases")(
  function* (input: {
    readonly now: Temporal.Instant;
    readonly limit: number;
  }) {
    const { db, transaction } = yield* WorkspaceDatabase;
    const finalization = yield* ProviderPaymentFinalizationService;
    const providers = yield* PaymentProviders;
    const registry = yield* OrderPaymentHandlers;
    const handler = registry.byKind["pass-purchase"];
    if (!handler)
      return {
        paymentsChecked: 0,
        fulfillmentRetried: 0,
        recoveriesRetried: 0,
      };

    const retryBefore = input.now.subtract({ minutes: 5 });
    const providerCreatedBefore = input.now.subtract({
      minutes: providerOrderAbandonmentTimeoutMinutes,
    });
    const pageIsOverdue = lte(
      sql`coalesce(${paymentAttempts.providerOrderCreatedAt}, ${paymentAttempts.createdAt})`,
      providerCreatedBefore
    );
    // Move each claimed row to the back before calling providers. This also
    // gives an interrupted or inconclusive run a finite retry delay.
    const { expired, ended, unfulfilled, recoveries } = yield* transaction(
      Effect.gen(function* () {
        const expired = yield* db
          .select({
            orderId: orders.id,
            paymentAttemptId: paymentAttempts.id,
            isOverdue: sql<boolean>`${pageIsOverdue}`,
          })
          .from(orders)
          .innerJoin(
            paymentAttempts,
            and(
              eq(paymentAttempts.id, orders.activePaymentAttemptId),
              eq(paymentAttempts.orderId, orders.id)
            )
          )
          .where(
            and(
              eq(orders.kind, "pass-purchase"),
              eq(orders.paymentState, "pending"),
              // Hosted-session abandonment cannot decide an ambiguous MIT.
              notExists(
                db
                  .select({
                    id: unlimitedAutoRenewalAuthorizations.paymentAttemptId,
                  })
                  .from(unlimitedAutoRenewalAuthorizations)
                  .where(
                    eq(
                      unlimitedAutoRenewalAuthorizations.scheduledOrderId,
                      orders.id
                    )
                  )
              ),
              inArray(paymentAttempts.provider, providers.activeProviders),
              inArray(paymentAttempts.state, ["created", "pending"]),
              lte(orders.updatedAt, retryBefore),
              or(
                hasUnsettledNotification(db, { now: input.now }),
                pageIsOverdue
              )
            )
          )
          .orderBy(asc(orders.updatedAt), asc(orders.id))
          .limit(input.limit)
          .for("no key update", { of: orders, skipLocked: true });
        const ended = yield* db
          .select({
            orderId: orders.id,
            paymentAttemptId: paymentAttempts.id,
          })
          .from(paymentAttempts)
          .innerJoin(orders, eq(orders.id, paymentAttempts.orderId))
          .where(
            and(
              eq(orders.kind, "pass-purchase"),
              inArray(paymentAttempts.provider, providers.activeProviders),
              lte(orders.updatedAt, retryBefore),
              isEndedPaymentCheckDue(db, input.now)
            )
          )
          .orderBy(
            asc(orders.updatedAt),
            asc(orders.id),
            asc(paymentAttempts.id)
          )
          .limit(input.limit)
          .for("no key update", { of: orders, skipLocked: true });
        const unfulfilled = yield* db
          .select({ orderId: orders.id })
          .from(orders)
          .leftJoin(
            entryPackGiftInvitations,
            eq(entryPackGiftInvitations.orderId, orders.id)
          )
          .where(
            and(
              eq(orders.kind, "pass-purchase"),
              or(
                and(
                  eq(orders.paymentState, "paid"),
                  or(
                    inArray(
                      orders.fulfillmentState,
                      unfinishedPassFulfillmentStates
                    ),
                    entryPackGiftInvitationDue(input.now)
                  )
                ),
                and(
                  eq(orders.paymentState, "complimentary"),
                  entryPackGiftInvitationDue(input.now)
                )
              ),
              lte(orders.updatedAt, retryBefore)
            )
          )
          .orderBy(asc(orders.updatedAt), asc(orders.id))
          .limit(input.limit)
          .for("no key update", { of: orders, skipLocked: true });
        const winningAttempt = eq(
          orders.activePaymentAttemptId,
          paymentAttempts.id
        );
        const supersededAttempt = sql`${orders.activePaymentAttemptId} is distinct from ${paymentAttempts.id}`;
        const unpaidOrder = inArray(
          orders.paymentState,
          endedUnpaidPaymentStates
        );
        const refundedPartially = and(
          eq(paymentAttempts.refundState, "refunded"),
          lt(paymentAttempts.refundedAmountValue, paymentAttempts.amountValue)
        );
        const recoveries = yield* db
          .select({ orderId: orders.id, paymentAttemptId: paymentAttempts.id })
          .from(paymentAttempts)
          .innerJoin(orders, eq(orders.id, paymentAttempts.orderId))
          .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
          .where(
            and(
              eq(passPurchases.product, "unlimited"),
              eq(paymentAttempts.state, "paid"),
              ne(paymentAttempts.provider, "internal"),
              lte(orders.updatedAt, retryBefore),
              or(
                and(
                  supersededAttempt,
                  or(
                    eq(paymentAttempts.refundState, "not_required"),
                    refundedPartially,
                    and(
                      eq(paymentAttempts.refundState, "required"),
                      lt(
                        paymentAttempts.refundTargetValue,
                        paymentAttempts.amountValue
                      )
                    )
                  )
                ),
                and(
                  winningAttempt,
                  unpaidOrder,
                  or(
                    eq(paymentAttempts.refundState, "not_required"),
                    and(
                      refundedPartially,
                      isNull(paymentAttempts.refundTargetValue)
                    ),
                    and(
                      isNull(orders.paidAt),
                      eq(paymentAttempts.refundState, "required"),
                      isNull(paymentAttempts.refundTargetValue)
                    ),
                    eq(passPurchases.status, "pending_payment")
                  )
                )
              )
            )
          )
          .orderBy(
            asc(orders.updatedAt),
            asc(orders.id),
            asc(paymentAttempts.id)
          )
          .limit(Math.min(input.limit, 2))
          .for("no key update", { of: orders, skipLocked: true });
        const claimed = [
          ...expired,
          ...ended,
          ...unfulfilled,
          ...recoveries,
        ].map(({ orderId }) => orderId);
        if (claimed.length > 0) {
          yield* db
            .update(orders)
            .set({ updatedAt: input.now })
            .where(inArray(orders.id, claimed));
        }
        return { expired, ended, unfulfilled, recoveries };
      })
    );
    for (const { orderId, paymentAttemptId, isOverdue } of expired) {
      yield* Effect.gen(function* () {
        const result = yield* finalization.finalizePendingProviderPayment({
          orderId,
          paymentAttemptId,
          abandonmentCheckedAt: input.now,
          verificationDeadline: "8 seconds",
        });
        if (result === "abandoned") {
          yield* handler.markTerminal({
            orderId,
            id: paymentAttemptId,
            state: "expired",
            failureCode: "payment_abandoned_after_provider_cutoff",
            fromAttemptStates: ["pending"],
          });
        }
        if (
          isOverdue &&
          (result === "pending" || result === "verification_mismatch")
        ) {
          const verification = yield* checkPassPayment(handler, {
            orderId,
            paymentAttemptId,
            checkedAt: input.now,
          });
          // A payment that never matched pays for nothing once it went back.
          if (verification?.moneyReturned === "fully") {
            yield* handler.markTerminal({
              orderId,
              id: paymentAttemptId,
              state: "failed",
              failureCode: "payment_money_returned",
              providerStatus: verification.providerStatus,
            });
          }
        }
      }).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Pass payment reconciliation failed", {
            orderId,
            cause,
          })
        )
      );
    }
    for (const { orderId, paymentAttemptId } of ended) {
      yield* checkPassPayment(handler, {
        orderId,
        paymentAttemptId,
        checkedAt: input.now,
      }).pipe(
        Effect.timeout("90 seconds"),
        Effect.catch((cause) =>
          Effect.logWarning("Ended pass payment could not be checked", {
            orderId,
            paymentAttemptId,
            cause,
          })
        )
      );
    }
    for (const recovery of recoveries) {
      yield* recordReturnedMoney(recovery.paymentAttemptId).pipe(
        Effect.andThen(handler.resumeRecovery(recovery)),
        Effect.timeout("90 seconds"),
        Effect.catch(() =>
          Effect.logWarning(
            "Unlimited pass payment recovery needs reconciliation",
            { orderId: recovery.orderId }
          )
        )
      );
    }
    for (const { orderId } of unfulfilled) {
      yield* handler.fulfill(orderId).pipe(
        Effect.catch(() =>
          Effect.logWarning("Pass fulfillment retry failed", {
            orderId,
          })
        )
      );
    }
    return {
      paymentsChecked: expired.length + ended.length,
      fulfillmentRetried: unfulfilled.length,
      recoveriesRetried: recoveries.length,
    };
  }
);

/**
 * Records a refund Nexi made since a recovery stopped, so that the recovery
 * can't grant a pass whose money went back. When Nexi doesn't say how much did,
 * staff owe the whole refund. Fails when Nexi doesn't answer.
 */
const recordReturnedMoney = Effect.fn("passPurchase.recordReturnedMoney")(
  function* (paymentAttemptId: typeof paymentAttempts.$inferSelect.id) {
    const { db, transaction } = yield* WorkspaceDatabase;
    const refunds = yield* PaymentRefundService;
    const money = yield* LatePaymentMoneyService;
    const [row] = yield* db
      .select({ attempt: paymentAttempts, correlationId: orders.correlationId })
      .from(paymentAttempts)
      .innerJoin(orders, eq(orders.id, paymentAttempts.orderId))
      .where(eq(paymentAttempts.id, paymentAttemptId));
    const attempt = row && toPaymentAttempt(row.attempt);
    if (row && attempt && isProviderPaymentAttempt(attempt)) {
      const refund = yield* refunds.reconcileAttempt({
        attempt,
        correlationId: row.correlationId,
      });
      if (
        refund === "no_refund" &&
        (yield* money.check(paymentAttemptId)) === "partly_returned"
      ) {
        yield* transaction(
          Effect.gen(function* () {
            const [current] = yield* db
              .select()
              .from(paymentAttempts)
              .where(eq(paymentAttempts.id, paymentAttemptId))
              .for("update");
            if (current)
              yield* requireFullPassRefund(current, yield* currentInstant);
          })
        );
      }
    }
  },
  Effect.provide(LatePaymentMoneyService.Default)
);

export const runPassPurchaseReconciliation = Effect.fn(
  "runPassPurchaseReconciliation"
)(function* (input: {
  readonly now: Temporal.Instant;
  readonly limit: number;
}) {
  const summary = yield* reconcilePassPurchases(input);
  const releasesChecked = yield* reconcileUnlimitedPassReleases(input);
  const moves = yield* PassDayMoves;
  const reseatsChecked = yield* moves.reconcile(input.limit);
  const tableMoves = yield* OpenSpaceTableMoves;
  const openSpaceMoveBatchesChecked = yield* tableMoves.reconcile(
    Math.min(input.limit, 2)
  );
  yield* reconcileTeamTableHolds({
    ...input,
    limit: Math.min(input.limit, 2),
  });
  const changesChecked = yield* reconcilePassChanges(Math.min(input.limit, 2));
  return {
    ...summary,
    releasesChecked,
    reseatsChecked,
    openSpaceMoveBatchesChecked,
    changesChecked,
  };
});

export const reconcileUnlimitedPassReleases = Effect.fn(
  "reconcileUnlimitedPassReleases"
)(function* (input: {
  readonly now: Temporal.Instant;
  readonly limit: number;
}) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const expiryDue = and(
    eq(passPurchases.status, "pending_payment"),
    or(
      and(
        eq(orders.paymentState, "not_started"),
        lte(passPurchases.holdsExpireAt, input.now)
      ),
      and(
        inArray(orders.paymentState, endedUnpaidPaymentStates),
        notExists(
          db
            .select({ id: paymentAttempts.id })
            .from(paymentAttempts)
            .where(
              and(
                eq(paymentAttempts.id, orders.activePaymentAttemptId),
                eq(paymentAttempts.state, "paid")
              )
            )
        )
      )
    )
  );
  const releaseDue = and(
    sql`not ${hasPendingPassChange(db, passPurchases.id)}`,
    or(
      eq(passPurchases.status, "void"),
      and(
        inArray(passPurchases.status, ["withdrawn", "cancelled"]),
        isNotNull(passPurchases.accessEndsOn)
      )
    ),
    exists(
      db
        .select({ id: workspaceReservations.id })
        .from(workspaceReservations)
        .where(
          and(
            eq(workspaceReservations.passId, passPurchases.id),
            notInArray(workspaceReservations.reservationState, [
              "cancelled",
              "hold_expired",
            ]),
            sql`(${passPurchases.accessEndsOn} is null or ${workspaceReservations.serviceDate} >= ${passPurchases.accessEndsOn}
              or ${workspaceReservations.reservationState} = 'cancelling')`
          )
        )
    )
  );
  const due = or(expiryDue, releaseDue);
  const batch = yield* db
    .select({ id: passPurchases.id })
    .from(passPurchases)
    .innerJoin(orders, eq(orders.id, passPurchases.id))
    .where(and(eq(passPurchases.product, "unlimited"), due))
    .orderBy(asc(orders.updatedAt), asc(orders.id))
    .limit(Math.min(input.limit, 2));

  for (const { id } of batch) {
    yield* Effect.gen(function* () {
      const purchase = yield* transaction(
        Effect.gen(function* () {
          const [entry] = yield* db
            .select({ order: orders, purchase: passPurchases })
            .from(passPurchases)
            .innerJoin(orders, eq(orders.id, passPurchases.id))
            .where(and(eq(passPurchases.id, id), due))
            .for("no key update", { of: orders });
          if (!entry) return undefined;
          yield* db
            .update(orders)
            .set({
              updatedAt: input.now,
              paymentState:
                entry.purchase.status === "pending_payment" &&
                entry.order.paymentState === "not_started"
                  ? "expired"
                  : entry.order.paymentState,
            })
            .where(eq(orders.id, id));
          if (entry.purchase.status !== "pending_payment")
            return entry.purchase;
          yield* settlePassPurchase(id);
          const [expired] = yield* db
            .select()
            .from(passPurchases)
            .where(eq(passPurchases.id, id));
          return expired;
        })
      );
      if (purchase) yield* releaseUnlimitedPassDays(purchase);
    }).pipe(
      WorkspaceLockSections.passPurchaseFulfillment(id),
      WorkspaceLockSections.unlimitedPassRecovery(id),
      Effect.timeout("90 seconds"),
      Effect.catch(() =>
        Effect.logWarning("Unlimited pass release needs reconciliation", {
          orderId: id,
        })
      )
    );
  }
  return batch.length;
});
