import type { NexiContractId } from "@deskohub/nexi";
import {
  eligibleUnlimitedRenewalSource,
  unlimitedRenewalIntentOpen,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewals";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { UnlimitedAutoRenewalDisclosure } from "@deskohub/workspace-domain/features/passes/unlimited-auto-renewal";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, exists, gte, lt } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceTransaction } from "../../../db/database.service";
import {
  unlimitedAutoRenewalAuthorizations as authorizations,
  customerAccounts,
  orders,
  passPurchases,
  paymentAttempts,
} from "../../../db/schema";

export const recordUnlimitedAutoRenewalAuthorization = Effect.fn(
  "recordUnlimitedAutoRenewalAuthorization"
)(function* (
  paymentAttemptId: PaymentAttemptId,
  holderVersion: number,
  disclosure: UnlimitedAutoRenewalDisclosure,
  quoteFingerprint: string,
  acceptedAt: Temporal.Instant,
  providerContractId?: NexiContractId
) {
  const { db } = yield* WorkspaceTransaction;
  yield* db.insert(authorizations).values({
    paymentAttemptId,
    providerContractId,
    holderVersion,
    nextRenewalOn: disclosure.nextRenewalOn,
    amountValue: disclosure.amount.value,
    amountExponent: disclosure.amount.exponent,
    currency: disclosure.amount.currency,
    termsPath: disclosure.termsPath,
    termsHash: disclosure.termsHash,
    quoteFingerprint,
    acceptedAt,
  });
});

export const cancelUnlimitedAutoRenewalAuthorization = Effect.fn(
  "cancelUnlimitedAutoRenewalAuthorization"
)(function* (
  paymentAttemptId: PaymentAttemptId,
  cancelledAt: Temporal.Instant
) {
  const { db } = yield* WorkspaceTransaction;
  yield* db
    .update(authorizations)
    .set({ cancelledAt })
    .where(
      and(
        eq(authorizations.paymentAttemptId, paymentAttemptId),
        unlimitedRenewalIntentOpen
      )
    );
});

/** A newly activated Unlimited pass covers any planned renewal day for its holder inside its paid period. */
export const recordPrepaidRenewalCoverage = Effect.fn(
  "recordPrepaidRenewalCoverage"
)(function* (purchase: typeof passPurchases.$inferSelect) {
  if (purchase.product !== "unlimited") {
    return;
  }

  const { db } = yield* WorkspaceTransaction;
  const source = db
    .select({ id: orders.id })
    .from(orders)
    .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
    .innerJoin(
      customerAccounts,
      eq(customerAccounts.id, passPurchases.holderAccountId)
    )
    .innerJoin(
      paymentAttempts,
      and(
        eq(paymentAttempts.orderId, orders.id),
        eq(paymentAttempts.id, orders.activePaymentAttemptId)
      )
    )
    .where(
      and(
        eq(paymentAttempts.id, authorizations.paymentAttemptId),
        eq(passPurchases.holderAccountId, purchase.holderAccountId),
        eligibleUnlimitedRenewalSource
      )
    );
  yield* db
    .update(authorizations)
    .set({ prepaidSuccessorOrderId: purchase.id })
    .where(
      and(
        unlimitedRenewalIntentOpen,
        gte(authorizations.nextRenewalOn, purchase.validFrom),
        lt(authorizations.nextRenewalOn, purchase.validUntil),
        exists(source)
      )
    );
});

/** Stops any open auto-renewal authorization belonging to `passId`. */
export const cancelPassUnlimitedAutoRenewal = Effect.fn(
  "cancelPassUnlimitedAutoRenewal"
)(function* (passId: OrderId, cancelledAt: Temporal.Instant) {
  const { db } = yield* WorkspaceTransaction;
  const passAttempt = db
    .select({ id: paymentAttempts.id })
    .from(paymentAttempts)
    .where(
      and(
        eq(paymentAttempts.id, authorizations.paymentAttemptId),
        eq(paymentAttempts.orderId, passId)
      )
    );
  yield* db
    .update(authorizations)
    .set({ cancelledAt })
    .where(and(unlimitedRenewalIntentOpen, exists(passAttempt)));
});

/** Moves any open auto-renewal authorization for `passId` to the new exclusive end date. */
export const syncPassUnlimitedAutoRenewalDate = Effect.fn(
  "syncPassUnlimitedAutoRenewalDate"
)(function* (passId: OrderId, nextRenewalOn: PlainDate) {
  const { db } = yield* WorkspaceTransaction;
  const passAttempt = db
    .select({ id: paymentAttempts.id })
    .from(paymentAttempts)
    .where(
      and(
        eq(paymentAttempts.id, authorizations.paymentAttemptId),
        eq(paymentAttempts.orderId, passId)
      )
    );
  yield* db
    .update(authorizations)
    .set({ nextRenewalOn })
    .where(and(unlimitedRenewalIntentOpen, exists(passAttempt)));
});
