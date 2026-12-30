import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import {
  currentInstant,
  type PlainDate,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  eq,
  exists,
  inArray,
  isNotNull,
  isNull,
  lte,
  or,
  type SQLWrapper,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { Effect } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../db/database.service";
import {
  unlimitedRenewalAgreements as agreements,
  customerAccounts,
  orders,
  passPurchases,
  paymentAttempts,
  type UnlimitedRenewalEndReason,
} from "../../../db/schema";

/** Everything that ends an agreement competes on this predicate on its row. */
export const isRenewalAgreementOpen = isNull(agreements.endedAt);

/** The agreement's current pass is paid for and still the customer's own. */
export const isRenewablePass = and(
  isNull(customerAccounts.deletedAt),
  eq(passPurchases.product, "unlimited"),
  eq(passPurchases.buyerAccountId, agreements.accountId),
  eq(passPurchases.holderAccountId, agreements.accountId),
  inArray(passPurchases.status, ["active", "expired"]),
  eq(orders.kind, "pass-purchase"),
  eq(orders.paymentState, "paid"),
  eq(paymentAttempts.state, "paid"),
  eq(paymentAttempts.refundState, "not_required")
);

/**
 * The agreement's charge has begun and can still buy a pass or be refunded: its
 * result is unknown, or it is paid and the pass isn't active yet.
 */
export const isRenewalChargeUnderWay = (db: WorkspaceDatabaseClient) => {
  const renewalOrders = alias(orders, "renewal_orders");
  const renewalPasses = alias(passPurchases, "renewal_passes");
  return sql<boolean>`${and(
    isNotNull(agreements.chargeStartedAt),
    exists(
      db
        .select({ id: renewalOrders.id })
        .from(renewalOrders)
        .innerJoin(renewalPasses, eq(renewalPasses.id, renewalOrders.id))
        .where(
          and(
            eq(renewalOrders.id, agreements.renewalOrderId),
            inArray(renewalOrders.paymentState, ["pending", "paid"]),
            eq(renewalPasses.status, "pending_payment")
          )
        )
    )
  )}`;
};

/**
 * Agreement row predicate for a renewal currently running: open and due today
 * (or earlier), charging, or holding a pending renewal order.
 */
const isAgreementRunning = (db: WorkspaceDatabaseClient, today: PlainDate) => {
  const renewalPasses = alias(passPurchases, "running_renewal_passes");
  return or(
    and(isRenewalAgreementOpen, lte(agreements.nextRenewalOn, today)),
    isRenewalChargeUnderWay(db),
    exists(
      db
        .select({ id: renewalPasses.id })
        .from(renewalPasses)
        .where(
          and(
            eq(renewalPasses.id, agreements.renewalOrderId),
            eq(renewalPasses.status, "pending_payment")
          )
        )
    )
  );
};

/** Whether an automatic renewal is currently running for `passId`. */
export const isPassAutoRenewalRunning = (
  db: WorkspaceDatabaseClient,
  passId: SQLWrapper,
  today: PlainDate
) =>
  sql<boolean>`exists (${db
    .select({ id: agreements.id })
    .from(agreements)
    .where(
      and(eq(agreements.currentPassId, passId), isAgreementRunning(db, today))
    )})`;

/** Whether `accountId`'s pass `passId` currently has an automatic renewal running. */
export const hasRunningUnlimitedAutoRenewal = Effect.fn(
  "hasRunningUnlimitedAutoRenewal"
)(function* (
  passId: OrderId,
  accountId: CustomerAccountId,
  now: Temporal.Instant
) {
  const { db } = yield* WorkspaceDatabase;
  const today = plainDateStringSchema.make(
    getCurrentWorkspaceDate(now).toString()
  );
  const [running] = yield* db
    .select({ id: agreements.id })
    .from(agreements)
    .where(
      and(
        eq(agreements.accountId, accountId),
        eq(agreements.currentPassId, passId),
        isAgreementRunning(db, today)
      )
    )
    .limit(1);
  return running !== undefined;
});

/** Each agreement with the pass that renews next, its order and its payment. */
export const selectRenewingPasses = (db: WorkspaceDatabaseClient) =>
  db
    .select({
      isChargeUnderWay: isRenewalChargeUnderWay(db),
      agreement: agreements,
      purchase: passPurchases,
      paidAttemptId: paymentAttempts.id,
      orderCustomerId: orders.dotyposCustomerId,
      accountCustomerId: customerAccounts.dotyposCustomerId,
    })
    .from(agreements)
    .innerJoin(passPurchases, eq(passPurchases.id, agreements.currentPassId))
    .innerJoin(customerAccounts, eq(customerAccounts.id, agreements.accountId))
    .innerJoin(orders, eq(orders.id, passPurchases.id))
    .innerJoin(
      paymentAttempts,
      and(
        eq(paymentAttempts.orderId, orders.id),
        eq(paymentAttempts.id, orders.activePaymentAttemptId)
      )
    )
    .$dynamic();

/** The stop a customer reads as their own or a newer pass's doing. */
export type UnlimitedAutoRenewalStopReason = Extract<
  UnlimitedRenewalEndReason,
  "customer" | "replaced"
>;

/** The stop a customer didn't ask for and has to act on. */
export type UnlimitedAutoRenewalFailure = Extract<
  UnlimitedRenewalEndReason,
  "payment-failed" | "not-renewed"
>;

export type UnlimitedAutoRenewal = {
  readonly status: "pending" | "cancelled";
  readonly canChangeCard?: true;
  /**
   * The renewal date has come and the next pass isn't active yet. After a stop,
   * the charge had begun before it and can still buy that pass.
   */
  readonly inProgress?: true;
  readonly latestCardOrderId?: string;
  readonly reason?: UnlimitedAutoRenewalStopReason;
  readonly failure?: UnlimitedAutoRenewalFailure;
  readonly nextRenewalOn: PlainDate;
  readonly amount: Money;
  readonly termsPath: string;
};

export type ActiveUnlimitedAutoRenewal = {
  readonly nextRenewalOn: PlainDate;
  readonly amount: Money;
};

export const renewalAmount = ({
  amountValue,
  amountExponent,
  currency,
}: Pick<
  typeof agreements.$inferSelect,
  "amountValue" | "amountExponent" | "currency"
>): Money => ({ value: amountValue, exponent: amountExponent, currency });

export const isRenewalDue = (
  { nextRenewalOn }: Pick<typeof agreements.$inferSelect, "nextRenewalOn">,
  now: Temporal.Instant
) =>
  Temporal.PlainDate.compare(nextRenewalOn, getCurrentWorkspaceDate(now)) <= 0;

const describeStop = (
  reason: UnlimitedRenewalEndReason
): Pick<UnlimitedAutoRenewal, "reason" | "failure"> => {
  switch (reason) {
    case "customer":
    case "replaced":
      return { reason };
    case "payment-failed":
    case "not-renewed":
      return { failure: reason };
    default:
      return {};
  }
};

/** Whether each pass the customer holds renews. A pass already renewed has no entry. */
export const listUnlimitedAutoRenewals = Effect.fn("listUnlimitedAutoRenewals")(
  function* (accountId: CustomerAccountId) {
    const { db } = yield* WorkspaceDatabase;
    const now = yield* currentInstant;
    const rows = yield* selectRenewingPasses(db).where(
      and(eq(agreements.accountId, accountId), isRenewablePass)
    );
    return new Map<OrderId, UnlimitedAutoRenewal>(
      rows.map(({ agreement, purchase, isChargeUnderWay }) => {
        const due = isRenewalDue(agreement, now);
        return [
          purchase.id,
          {
            ...(agreement.endReason
              ? {
                  status: "cancelled",
                  ...describeStop(agreement.endReason),
                  ...(isChargeUnderWay && { inProgress: true as const }),
                }
              : {
                  status: "pending",
                  ...(due
                    ? { inProgress: true as const }
                    : { canChangeCard: true as const }),
                }),
            ...(agreement.latestCardOrderId && {
              latestCardOrderId: agreement.latestCardOrderId,
            }),
            nextRenewalOn: agreement.nextRenewalOn,
            amount: renewalAmount(agreement),
            termsPath: agreement.termsPath,
          },
        ];
      })
    );
  }
);

/** The open renewal of the pass, if it is the one its agreement renews next. */
export const findOpenRenewal = Effect.fn("findOpenRenewal")(function* (
  accountId: CustomerAccountId,
  passId: OrderId
) {
  const { db } = yield* WorkspaceDatabase;
  const [row] = yield* selectRenewingPasses(db).where(
    and(
      eq(agreements.accountId, accountId),
      eq(passPurchases.id, passId),
      isRenewalAgreementOpen,
      isRenewablePass
    )
  );
  return row?.agreement;
});

/** Returns the active auto-renewal schedule for a single paid Unlimited order, if any. */
export const findActiveUnlimitedAutoRenewal = Effect.fn(
  "findActiveUnlimitedAutoRenewal"
)(function* (accountId: CustomerAccountId, orderId: OrderId) {
  const agreement = yield* findOpenRenewal(accountId, orderId);
  return (
    agreement &&
    ({
      nextRenewalOn: agreement.nextRenewalOn,
      amount: renewalAmount(agreement),
    } satisfies ActiveUnlimitedAutoRenewal)
  );
});
