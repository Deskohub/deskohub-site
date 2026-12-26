import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import {
  isEndedUnpaidPaymentState,
  type OrderId,
} from "@deskohub/workspace-domain/features/order/order";
import { isEntryPackQuoteExpired } from "@deskohub/workspace-domain/features/passes/pass-offer";
import { getCoworkReservationInterval } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, inArray, isNull, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  WorkspaceDatabase,
  WorkspaceTransaction,
} from "../../../db/database.service";
import {
  customerAccounts,
  orders,
  passPurchases,
  paymentAttempts,
  workspaceReservations,
} from "../../../db/schema";
import { queueInitialEntryPackGift } from "./entry-pack-gift";
import {
  continueRenewalsWithPass,
  endRenewalOfOrder,
  queueRenewalChargeNotices,
  releaseRenewalOrder,
} from "./unlimited-auto-renewal-ledger";
import { keepsUnlimitedRenewalSource } from "./unlimited-pass-window";

type UnlimitedServiceDate = Pick<
  typeof passPurchases.$inferSelect,
  "tier" | "validFrom"
>;

export const hasUnlimitedPassFirstDayEnded = (
  purchase: UnlimitedServiceDate,
  now: Temporal.Instant
) => {
  const { endsAt } = getCoworkReservationInterval(
    purchase.tier === "open-space" ? "open-space" : "reserved-desk",
    purchase.validFrom
  );
  return Temporal.Instant.compare(now, endsAt) >= 0;
};

export const hasPassQuoteExpired = (
  now: Temporal.Instant,
  purchase: Pick<
    typeof passPurchases.$inferSelect,
    "product" | "tier" | "validFrom" | "validUntil" | "holdsExpireAt"
  >
) =>
  purchase.product === "entry-pack"
    ? isEntryPackQuoteExpired(now, purchase.validUntil)
    : hasUnlimitedPassFirstDayEnded(purchase, now) ||
      !purchase.holdsExpireAt ||
      Temporal.Instant.compare(now, purchase.holdsExpireAt) >= 0;

export const isUnsolicitedPartialPassRefund = (
  attempt: typeof paymentAttempts.$inferSelect
) =>
  attempt.refundState === "refunded" &&
  attempt.refundTargetValue === null &&
  attempt.refundedAmountValue !== null &&
  attempt.refundedAmountValue < attempt.amountValue;

const tellRenewalRefund = (orderId: OrderId) =>
  queueRenewalChargeNotices(orderId, ["customer-refund", "staff-refund"]);

/** How a renewal charge ends that Nexi never confirmed or refused in time. */
export const unconfirmedRenewalChargeCode = "nexi_payment_unconfirmed";

/** Ends the renewal its charge paid nothing for, and queues what to tell whom. */
const settleUnpaidRenewal = Effect.fn("settleUnpaidRenewal")(function* (
  orderId: OrderId,
  attemptId: PaymentAttemptId
) {
  const { db } = yield* WorkspaceTransaction;
  const [attempt] = yield* db
    .select({ failureCode: paymentAttempts.failureCode })
    .from(paymentAttempts)
    .where(eq(paymentAttempts.id, attemptId));
  const isUnconfirmed = attempt?.failureCode === unconfirmedRenewalChargeCode;
  yield* endRenewalOfOrder(orderId, {
    reason: isUnconfirmed ? "not-renewed" : "payment-failed",
    at: yield* currentInstant,
  });
  yield* queueRenewalChargeNotices(
    orderId,
    isUnconfirmed
      ? ["customer-unconfirmed", "staff-unconfirmed"]
      : ["customer-not-renewed"]
  );
});

/**
 * Makes the whole payment due back. A renewal's customer and staff are told of
 * it here, whatever ended the renewal. The caller holds the payment attempt
 * row lock.
 */
export const requireFullPassRefund = Effect.fn("requireFullPassRefund")(
  function* (
    attempt: typeof paymentAttempts.$inferSelect,
    now: Temporal.Instant
  ) {
    yield* tellRenewalRefund(attempt.orderId);
    if (
      attempt.provider === "internal" ||
      (attempt.refundedAmountValue ?? 0) >= attempt.amountValue ||
      (attempt.refundState === "required" &&
        attempt.refundTargetValue === attempt.amountValue)
    )
      return;
    const { db } = yield* WorkspaceTransaction;
    yield* db
      .update(paymentAttempts)
      .set({
        refundState: "required",
        refundTargetValue: attempt.amountValue,
        updatedAt: now,
      })
      .where(eq(paymentAttempts.id, attempt.id));
  }
);

const checkUnlimitedActivation = Effect.fn("checkUnlimitedActivation")(
  function* (
    order: typeof orders.$inferSelect,
    attemptId: PaymentAttemptId,
    confirmationRejected = false
  ) {
    if (
      order.paymentState !== "paid" ||
      order.activePaymentAttemptId !== attemptId
    )
      return false;
    const { db } = yield* WorkspaceTransaction;
    const [attempt] = yield* db
      .select()
      .from(paymentAttempts)
      .where(
        and(
          eq(paymentAttempts.id, attemptId),
          eq(paymentAttempts.orderId, order.id)
        )
      )
      .for("update");
    if (attempt?.state !== "paid") return false;
    const [purchase] = yield* db
      .select({
        tier: passPurchases.tier,
        validFrom: passPurchases.validFrom,
        holderAccountId: passPurchases.holderAccountId,
        renewsPassId: passPurchases.renewsPassId,
      })
      .from(passPurchases)
      .where(
        and(
          eq(passPurchases.id, order.id),
          eq(passPurchases.product, "unlimited"),
          eq(passPurchases.status, "pending_payment")
        )
      );
    if (!purchase) return false;
    const [holder] = yield* db
      .select({ id: customerAccounts.id })
      .from(customerAccounts)
      .where(
        and(
          eq(customerAccounts.id, purchase.holderAccountId),
          isNull(customerAccounts.deletedAt)
        )
      )
      .for("no key update");
    const now = yield* currentInstant;
    const unavailable =
      !holder ||
      confirmationRejected ||
      hasUnlimitedPassFirstDayEnded(purchase, now) ||
      !(yield* keepsUnlimitedRenewalSource(db, purchase));
    if (!unavailable && attempt.refundState === "not_required") return true;
    if (!unavailable && isUnsolicitedPartialPassRefund(attempt)) {
      yield* Effect.logWarning(
        "Unlimited pass activation after an unsolicited partial refund needs operational review",
        { orderId: order.id }
      );
      return true;
    }

    const [ended] = yield* db
      .update(passPurchases)
      .set({ status: "void" })
      .where(
        and(
          eq(passPurchases.id, order.id),
          eq(passPurchases.product, "unlimited"),
          eq(passPurchases.status, "pending_payment")
        )
      )
      .returning({ id: passPurchases.id });
    if (!ended) return false;

    yield* endRenewalOfOrder(order.id, {
      reason: "not-renewed",
      at: now,
    });
    yield* unavailable
      ? requireFullPassRefund(attempt, now)
      : tellRenewalRefund(order.id);
    const unavailableCode = holder
      ? "unlimited_pass_day_unavailable"
      : "unlimited_pass_holder_unavailable";
    yield* db
      .update(orders)
      .set({
        fulfillmentState: "failed",
        fulfillmentFailedAt: now,
        fulfillmentFailureCode: unavailable
          ? unavailableCode
          : "unlimited_pass_payment_refunded",
        updatedAt: now,
      })
      .where(eq(orders.id, order.id));
    return false;
  }
);

export const canConfirmUnlimitedPass = Effect.fn("canConfirmUnlimitedPass")(
  function* (
    id: OrderId,
    attemptId: PaymentAttemptId,
    confirmationRejected = false
  ) {
    const { db, transaction } = yield* WorkspaceDatabase;
    return yield* transaction(
      Effect.gen(function* () {
        const [order] = yield* db
          .select()
          .from(orders)
          .where(eq(orders.id, id))
          .for("no key update");
        return order
          ? yield* checkUnlimitedActivation(
              order,
              attemptId,
              confirmationRejected
            )
          : false;
      })
    );
  }
);

/** Reconcile the pack from the authoritative order after shared settlement. */
export const settlePassPurchase = Effect.fn("settlePassPurchase")(function* (
  id: OrderId,
  confirmedAttemptId?: PaymentAttemptId
) {
  const { db, transaction } = yield* WorkspaceDatabase;
  return yield* transaction(
    Effect.gen(function* () {
      const [order] = yield* db
        .select()
        .from(orders)
        .where(and(eq(orders.id, id), eq(orders.kind, "pass-purchase")))
        .for("no key update");

      if (!order) return undefined;

      const [pass] = yield* db
        .select({ product: passPurchases.product })
        .from(passPurchases)
        .where(eq(passPurchases.id, id));
      if (!pass) return undefined;

      if (order.paymentState === "paid") {
        if (pass.product === "unlimited" && !confirmedAttemptId) {
          yield* db
            .update(workspaceReservations)
            .set({
              reservationState: "confirming",
              paymentState: "paid",
              fulfillmentState: "processing",
              paidAt: order.paidAt,
              updatedAt: order.updatedAt,
            })
            .where(
              and(
                eq(workspaceReservations.passId, id),
                eq(workspaceReservations.reservationState, "held")
              )
            );
          return undefined;
        }
        if (
          pass.product === "unlimited" &&
          confirmedAttemptId &&
          !(yield* checkUnlimitedActivation(order, confirmedAttemptId))
        )
          return undefined;
        const activatedAt = yield* currentInstant;
        const [purchase] = yield* db
          .update(passPurchases)
          .set({
            status: "active",
            giftIssuedAt: sql`case when ${passPurchases.buyerAccountId} <> ${passPurchases.holderAccountId}
              then ${activatedAt.toString()}::timestamptz end`,
          })
          .where(
            and(
              eq(passPurchases.id, id),
              inArray(passPurchases.status, ["pending_payment", "void"])
            )
          )
          .returning();
        if (purchase) {
          yield* continueRenewalsWithPass(
            purchase,
            order.activePaymentAttemptId,
            activatedAt
          );
          yield* queueInitialEntryPackGift(purchase, activatedAt);
        }
        return purchase;
      }

      if (isEndedUnpaidPaymentState(order.paymentState)) {
        // An order that never got a payment attempt charged nothing, so its
        // renewal may still try another.
        yield* order.activePaymentAttemptId
          ? settleUnpaidRenewal(id, order.activePaymentAttemptId)
          : releaseRenewalOrder(id);
        if (pass.product === "unlimited") {
          yield* db
            .update(workspaceReservations)
            .set({
              paymentState: order.paymentState,
              updatedAt: order.updatedAt,
            })
            .where(eq(workspaceReservations.passId, id));
        }
        yield* db
          .update(passPurchases)
          .set({ status: "void" })
          .where(
            and(
              eq(passPurchases.id, id),
              eq(passPurchases.status, "pending_payment")
            )
          );
      }
      return undefined;
    })
  );
});
