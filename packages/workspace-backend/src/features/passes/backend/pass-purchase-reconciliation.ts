import type { PaymentProvider } from "@deskohub/workspace-domain/features/checkout/payment-provider";
import { providerOrderAbandonmentTimeoutMinutes } from "@deskohub/workspace-domain/features/checkout/provider-order-abandonment";
import { endedUnpaidPaymentStates } from "@deskohub/workspace-domain/features/order/order";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  isNull,
  lt,
  lte,
  ne,
  notExists,
  or,
  sql,
} from "drizzle-orm";
import { Effect, Exit } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../db/database.service";
import {
  paymentRetryDue,
  readNeeds,
  recoveryNeed,
} from "../../../db/recovery-need";
import {
  contractWithdrawals,
  entryPackGiftInvitations,
  orders,
  passAdministrationChanges,
  passPurchases,
  paymentAttempts,
} from "../../../db/schema";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import { LatePaymentMoneyService } from "../../checkout/backend/payment/late-payment-money.service";
import { OrderPaymentHandlers } from "../../checkout/backend/payment/order-payment-handlers.service";
import { PaymentProviders } from "../../checkout/backend/payment/payment-provider";
import { PaymentRefundService } from "../../checkout/backend/payment/payment-refund.service";
import { ProviderPaymentFinalizationService } from "../../checkout/backend/payment/provider-payment-finalization.service";
import { unpaidOutcomeColumns } from "../../checkout/backend/payment/unpaid-outcome";
import {
  isProviderPaymentAttempt,
  toPaymentAttempt,
} from "../../checkout/backend/repositories/payment-attempt.repository";
import {
  endedCardChecks,
  notificationDue,
} from "../../checkout/backend/repositories/unsettled-payment-notification";
import { holdsUnsettledProviderMoney } from "../../checkout/backend/repositories/unsettled-provider-money";
import { OpenSpaceTableMoves } from "../../team-table/backend/open-space-table-moves";
import { reconcileTeamTableHolds } from "../../team-table/backend/reconcile-team-table-holds";
import { reconcilePassChanges } from "../admin/complete-pass-change";
import { entryPackGiftInvitationDue } from "./entry-pack-gift";
import {
  requireFullPassRefund,
  settlePassPurchase,
} from "./entry-pack-settlement";
import {
  checkPassPayment,
  isEndedPassPayment,
  isWrittenOffRenewalCheckDue,
} from "./pass-payment-check";
import { unfinishedPassFulfillmentStates } from "./unfinished-pass-purchase";
import { PassDayMoves } from "./unlimited-pass-day-moves";
import { releaseUnlimitedPassDays } from "./unlimited-pass-holds";
import { isUnlimitedPassReleaseDue } from "./unlimited-pass-release-due";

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

    const retryBefore = input.now.subtract(passRetry);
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
              pendingPassPayment(db, providers.activeProviders),
              lte(orders.updatedAt, retryBefore),
              or(lte(notificationDue(db), input.now), pageIsOverdue)
            )
          )
          .orderBy(asc(orders.updatedAt), asc(orders.id))
          .limit(input.limit)
          .for("no key update", { of: orders, skipLocked: true });
        const checks = endedCardChecks(db, input.now);
        const renewalCheckDue = isWrittenOffRenewalCheckDue(db, input.now);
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
              isEndedPassPayment(db),
              or(lte(checks.sweep, input.now), renewalCheckDue),
              or(
                lte(orders.updatedAt, retryBefore),
                lte(checks.notificationCheck, input.now)
              )
            )
          )
          .orderBy(
            // Never let ordinary follow-ups crowd out held money or notifications.
            sql`case when ${holdsUnsettledProviderMoney} or ${checks.notification} is not null then 0 else 1 end`,
            asc(orders.updatedAt),
            asc(orders.id),
            asc(paymentAttempts.id)
          )
          .limit(input.limit)
          .for("no key update", {
            of: [orders, paymentAttempts],
            skipLocked: true,
          });
        // Claim each ended attempt before releasing the locks. A completed
        // check can accept new evidence even while the order is cooling down.
        if (ended.length > 0) {
          yield* db
            .update(paymentAttempts)
            .set({ refundCheckedAt: input.now })
            .where(
              inArray(
                paymentAttempts.id,
                ended.map(({ paymentAttemptId }) => paymentAttemptId)
              )
            );
        }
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
                buyerDue,
                and(giftOrder, entryPackGiftInvitationDue(input.now))
              ),
              lte(orders.updatedAt, retryBefore)
            )
          )
          .orderBy(asc(orders.updatedAt), asc(orders.id))
          .limit(input.limit)
          .for("no key update", { of: orders, skipLocked: true });
        const recoveries = yield* db
          .select({ orderId: orders.id, paymentAttemptId: paymentAttempts.id })
          .from(paymentAttempts)
          .innerJoin(orders, eq(orders.id, paymentAttempts.orderId))
          .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
          .where(and(interruptedRecovery, lte(orders.updatedAt, retryBefore)))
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
            ...unpaidOutcomeColumns("abandoned"),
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

/**
 * Each step finds its own work, so one that fails doesn't hold back the ones
 * after it. The run still fails, with the cause of every failed step.
 */
export const runPassPurchaseReconciliation = Effect.fn(
  "runPassPurchaseReconciliation"
)(function* (input: {
  readonly now: Temporal.Instant;
  readonly limit: number;
}) {
  const moves = yield* PassDayMoves;
  const tableMoves = yield* OpenSpaceTableMoves;
  const limit = Math.min(input.limit, 2);
  const steps = {
    purchases: yield* Effect.exit(reconcilePassPurchases(input)),
    releases: yield* Effect.exit(reconcileUnlimitedPassReleases(input)),
    reseats: yield* Effect.exit(moves.reconcile(input.limit)),
    tableMoves: yield* Effect.exit(tableMoves.reconcile(limit)),
    teamTableHolds: yield* Effect.exit(
      reconcileTeamTableHolds({ ...input, limit })
    ),
    changes: yield* Effect.exit(reconcilePassChanges(limit)),
  };
  yield* Exit.asVoidAll(Object.values(steps));
  return {
    ...(yield* steps.purchases),
    releasesChecked: yield* steps.releases,
    reseatsChecked: yield* steps.reseats,
    openSpaceMoveBatchesChecked: yield* steps.tableMoves,
    changesChecked: yield* steps.changes,
  };
});

export const reconcileUnlimitedPassReleases = Effect.fn(
  "reconcileUnlimitedPassReleases"
)(function* (input: {
  readonly now: Temporal.Instant;
  readonly limit: number;
}) {
  const { db, transaction } = yield* WorkspaceDatabase;
  const due = releaseDue(db, input.now);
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

const passRetry = { minutes: 5 };
const pendingPassPayment = (
  db: WorkspaceDatabaseClient,
  activeProviders: readonly PaymentProvider[]
) =>
  and(
    eq(orders.kind, "pass-purchase"),
    eq(orders.paymentState, "pending"),
    // A renewal's charge has no hosted page to abandon. The renewal run
    // settles it.
    notExists(
      db
        .select({ id: passPurchases.id })
        .from(passPurchases)
        .where(
          and(
            eq(passPurchases.id, orders.id),
            isNotNull(passPurchases.renewalAgreementId)
          )
        )
    ),
    inArray(paymentAttempts.provider, activeProviders),
    inArray(paymentAttempts.state, ["created", "pending"])
  );

const buyerDue = and(
  eq(orders.paymentState, "paid"),
  inArray(orders.fulfillmentState, unfinishedPassFulfillmentStates)
);
const giftOrder = inArray(orders.paymentState, ["paid", "complimentary"]);
const winningAttempt = eq(orders.activePaymentAttemptId, paymentAttempts.id);
const supersededAttempt = sql`${orders.activePaymentAttemptId} is distinct from ${paymentAttempts.id}`;
const unpaidOrder = inArray(orders.paymentState, endedUnpaidPaymentStates);
const refundedPartially = and(
  eq(paymentAttempts.refundState, "refunded"),
  lt(paymentAttempts.refundedAmountValue, paymentAttempts.amountValue)
);

const interruptedRecovery = and(
  eq(passPurchases.product, "unlimited"),
  eq(paymentAttempts.state, "paid"),
  ne(paymentAttempts.provider, "internal"),

  or(
    and(
      supersededAttempt,
      or(
        eq(paymentAttempts.refundState, "not_required"),
        refundedPartially,
        and(
          eq(paymentAttempts.refundState, "required"),
          lt(paymentAttempts.refundTargetValue, paymentAttempts.amountValue)
        )
      )
    ),
    and(
      winningAttempt,
      unpaidOrder,
      or(
        eq(paymentAttempts.refundState, "not_required"),
        and(refundedPartially, isNull(paymentAttempts.refundTargetValue)),
        and(
          isNull(orders.paidAt),
          eq(paymentAttempts.refundState, "required"),
          isNull(paymentAttempts.refundTargetValue)
        ),
        eq(passPurchases.status, "pending_payment")
      )
    )
  )
);

const releaseDue = (db: WorkspaceDatabaseClient, now?: Temporal.Instant) => {
  const expiryDue = and(
    eq(passPurchases.status, "pending_payment"),
    or(
      and(
        eq(orders.paymentState, "not_started"),
        now
          ? lte(passPurchases.holdsExpireAt, now)
          : isNotNull(passPurchases.holdsExpireAt)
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
  return or(expiryDue, isUnlimitedPassReleaseDue(db));
};

export const nextPassPurchases = Effect.fn("nextPassPurchases")(function* (
  now: Temporal.Instant
) {
  const { db } = yield* WorkspaceDatabase;
  const { activeProviders } = yield* PaymentProviders;
  const retry = (origin: Parameters<typeof paymentRetryDue>[1]) =>
    paymentRetryDue(orders.updatedAt, origin, passRetry.minutes);
  const overdue = sql`coalesce(${paymentAttempts.providerOrderCreatedAt}, ${paymentAttempts.createdAt}) + make_interval(mins => ${providerOrderAbandonmentTimeoutMinutes})`;
  const { notification, notificationCheck, evidence } = endedCardChecks(
    db,
    now
  );
  const gift = entryPackGiftInvitations.nextAttemptAt;
  // The job rotates orders.updatedAt even on failure. Use the event that
  // caused a release, including a withdrawal or change on an old pass.
  const expiry = sql`case when ${passPurchases.status} = 'pending_payment' and ${orders.paymentState} = 'not_started'
    then ${passPurchases.holdsExpireAt}
    else greatest(${orders.createdAt},
      (select max(${contractWithdrawals.submittedAt}) from ${contractWithdrawals}
        where ${contractWithdrawals.contractKind} = 'unlimited-pass' and ${contractWithdrawals.contractId} = ${orders.id}),
      (select max(${passAdministrationChanges.requestedAt}) from ${passAdministrationChanges}
        where ${passAdministrationChanges.passId} = ${orders.id}),
      (select max(${paymentAttempts.updatedAt}) from ${paymentAttempts}
        where ${paymentAttempts.orderId} = ${orders.id})) end`;
  return yield* readNeeds(
    db
      .select(
        recoveryNeed(
          now,
          sql`greatest(${retry(paymentAttempts.createdAt)}, least(${overdue}, ${notificationDue(db)}))`,
          evidence
        )
      )
      .from(orders)
      .innerJoin(
        paymentAttempts,
        and(
          eq(paymentAttempts.id, orders.activePaymentAttemptId),
          eq(paymentAttempts.orderId, orders.id)
        )
      )
      .where(pendingPassPayment(db, activeProviders)),
    db
      .select(recoveryNeed(now, notificationCheck, evidence))
      .from(paymentAttempts)
      .innerJoin(orders, eq(orders.id, paymentAttempts.orderId))
      .where(
        and(
          eq(orders.kind, "pass-purchase"),
          inArray(paymentAttempts.provider, activeProviders),
          isEndedPassPayment(db),
          isNotNull(notification)
        )
      ),
    db
      .select(recoveryNeed(now, retry(orders.paidAt), orders.paidAt))
      .from(orders)
      .where(and(eq(orders.kind, "pass-purchase"), buyerDue)),
    db
      .select(
        recoveryNeed(
          now,
          sql`greatest(${retry(entryPackGiftInvitations.requestedAt)}, ${gift})`,
          entryPackGiftInvitations.requestedAt
        )
      )
      .from(orders)
      .innerJoin(
        entryPackGiftInvitations,
        eq(entryPackGiftInvitations.orderId, orders.id)
      )
      .where(and(eq(orders.kind, "pass-purchase"), giftOrder, isNotNull(gift))),
    db
      .select(
        recoveryNeed(
          now,
          retry(paymentAttempts.updatedAt),
          paymentAttempts.updatedAt
        )
      )
      .from(paymentAttempts)
      .innerJoin(orders, eq(orders.id, paymentAttempts.orderId))
      .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
      .where(interruptedRecovery),
    db
      .select(recoveryNeed(now, expiry, expiry))
      .from(passPurchases)
      .innerJoin(orders, eq(orders.id, passPurchases.id))
      .where(and(eq(passPurchases.product, "unlimited"), releaseDue(db)))
  );
});
