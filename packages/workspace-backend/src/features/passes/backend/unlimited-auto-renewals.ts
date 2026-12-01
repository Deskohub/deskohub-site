import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, inArray, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  unlimitedAutoRenewalAuthorizations as authorizations,
  orders,
  passPurchases,
  paymentAttempts,
} from "../../../db/schema";

// Both ways to stop an intent compete on this predicate on the same row.
export const unlimitedRenewalIntentOpen = and(
  isNull(authorizations.cancelledAt),
  isNull(authorizations.prepaidSuccessorOrderId)
);

export const eligibleUnlimitedRenewalSource = and(
  eq(passPurchases.product, "unlimited"),
  eq(passPurchases.autoRenew, true),
  eq(passPurchases.buyerAccountId, passPurchases.holderAccountId),
  eq(passPurchases.holderVersion, authorizations.holderVersion),
  inArray(passPurchases.status, ["active", "expired"]),
  eq(orders.kind, "pass-purchase"),
  eq(orders.paymentState, "paid"),
  eq(paymentAttempts.state, "paid"),
  eq(paymentAttempts.refundState, "not_required")
);

export type UnlimitedAutoRenewal = {
  readonly status: "pending" | "cancelled";
  readonly nextRenewalOn: PlainDate;
  readonly amount: Money;
};

export type ActiveUnlimitedAutoRenewal = {
  readonly nextRenewalOn: PlainDate;
  readonly amount: Money;
};

export const ownedUnlimitedAutoRenewals = Effect.fnUntraced(function* (
  accountId: CustomerAccountId,
  orderId?: OrderId
) {
  const { db } = yield* WorkspaceDatabase;
  return db
    .select({
      orderId: passPurchases.id,
      paymentAttemptId: authorizations.paymentAttemptId,
      nextRenewalOn: authorizations.nextRenewalOn,
      amountValue: authorizations.amountValue,
      amountExponent: authorizations.amountExponent,
      currency: authorizations.currency,
      cancelledAt: authorizations.cancelledAt,
      prepaidSuccessorOrderId: authorizations.prepaidSuccessorOrderId,
    })
    .from(passPurchases)
    .innerJoin(orders, eq(orders.id, passPurchases.id))
    .innerJoin(
      paymentAttempts,
      and(
        eq(paymentAttempts.orderId, orders.id),
        eq(paymentAttempts.id, orders.activePaymentAttemptId)
      )
    )
    .innerJoin(
      authorizations,
      eq(authorizations.paymentAttemptId, paymentAttempts.id)
    )
    .where(
      and(
        orderId === undefined ? undefined : eq(passPurchases.id, orderId),
        eq(passPurchases.holderAccountId, accountId),
        eligibleUnlimitedRenewalSource
      )
    );
});

/** The paid, active pass and its winning attempt establish the renewal intent. */
export const listUnlimitedAutoRenewals = Effect.fn("listUnlimitedAutoRenewals")(
  function* (accountId: CustomerAccountId) {
    const query = yield* ownedUnlimitedAutoRenewals(accountId);
    const rows = yield* query;
    return new Map<OrderId, UnlimitedAutoRenewal>(
      rows.map((row) => [
        row.orderId,
        {
          status:
            row.cancelledAt || row.prepaidSuccessorOrderId
              ? "cancelled"
              : "pending",
          nextRenewalOn: row.nextRenewalOn,
          amount: {
            value: row.amountValue,
            exponent: row.amountExponent,
            currency: row.currency,
          },
        },
      ])
    );
  }
);

/** Returns the active auto-renewal schedule for a single paid Unlimited order, if any. */
export const findActiveUnlimitedAutoRenewal = Effect.fn(
  "findActiveUnlimitedAutoRenewal"
)(function* (accountId: CustomerAccountId, orderId: OrderId) {
  const query = yield* ownedUnlimitedAutoRenewals(accountId, orderId);
  const [row] = yield* query;
  if (!row || row.cancelledAt || row.prepaidSuccessorOrderId) return undefined;
  return {
    nextRenewalOn: row.nextRenewalOn,
    amount: {
      value: row.amountValue,
      exponent: row.amountExponent,
      currency: row.currency,
    },
  } satisfies ActiveUnlimitedAutoRenewal;
});
