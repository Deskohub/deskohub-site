import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { paymentSubmitLegalEvidenceSource } from "@deskohub/workspace-domain/features/checkout/legal-evidence";
import {
  type OrderId,
  orderIdSchema,
} from "@deskohub/workspace-domain/features/order/order";
import type { PassProduct } from "@deskohub/workspace-domain/features/passes/pass-offer";
import type { WithdrawalRefundBasis } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-assessment";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { and, desc, eq, ne, sql } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import {
  type WorkspaceDatabaseClient,
  WorkspaceTransaction,
} from "../../../db/database.service";
import {
  legalEvidenceEvents,
  orders,
  passPurchases,
  paymentAttempts,
} from "../../../db/schema";
import { ReferralInvitationLedger } from "../../referrals/referral-invitation-ledger";
import { hasPendingPassChange } from "./pass-administration-pending";

export const decodePassWithdrawalOrderId = Schema.decodeOption(orderIdSchema);

export const readPaidPassForWithdrawal = (
  db: WorkspaceDatabaseClient,
  id: OrderId,
  buyerAccountId: CustomerAccountId,
  product: PassProduct["kind"]
) =>
  db
    .select({
      status: passPurchases.status,
      tier: passPurchases.tier,
      entryCount: passPurchases.entryCount,
      validFrom: passPurchases.validFrom,
      validUntil: passPurchases.validUntil,
      buyerConfirmationDeliveredAt: passPurchases.buyerConfirmationDeliveredAt,
      attemptId: paymentAttempts.id,
      paidValue: paymentAttempts.amountValue,
      exponent: paymentAttempts.amountExponent,
      currency: paymentAttempts.currency,
    })
    .from(passPurchases)
    .innerJoin(orders, eq(orders.id, passPurchases.id))
    .innerJoin(
      paymentAttempts,
      and(
        eq(paymentAttempts.id, orders.activePaymentAttemptId),
        eq(paymentAttempts.orderId, orders.id),
        eq(paymentAttempts.state, "paid")
      )
    )
    .where(
      and(
        eq(passPurchases.id, id),
        eq(passPurchases.product, product),
        eq(passPurchases.buyerAccountId, buyerAccountId),
        eq(orders.kind, "pass-purchase"),
        eq(orders.paymentState, "paid")
      )
    );

export const paidPassAmount = (pass: {
  readonly paidValue: number;
  readonly exponent: number;
  readonly currency: string;
}): Money => ({
  value: pass.paidValue,
  exponent: pass.exponent,
  currency: pass.currency,
});

export const readPassEarlyPerformanceConsent = Effect.fnUntraced(function* (
  db: WorkspaceDatabaseClient,
  orderId: OrderId,
  product: PassProduct["kind"]
) {
  const [terms] = yield* db
    .select({ acknowledgements: legalEvidenceEvents.acknowledgements })
    .from(legalEvidenceEvents)
    .where(
      and(
        eq(legalEvidenceEvents.orderId, orderId),
        eq(legalEvidenceEvents.documentKey, "termsAndConditions"),
        eq(legalEvidenceEvents.source, paymentSubmitLegalEvidenceSource),
        eq(legalEvidenceEvents.accepted, true)
      )
    )
    .orderBy(desc(legalEvidenceEvents.acceptedAt), desc(legalEvidenceEvents.id))
    .limit(1);
  if (!terms) return undefined;
  return (
    terms.acknowledgements?.earlyPerformanceConsent === true &&
    (product === "entry-pack"
      ? terms.acknowledgements.entryPackEarlyStartRequested === true
      : terms.acknowledgements.unlimitedPassEarlyStartRequested === true)
  );
});

/**
 * Locks the pass order a withdrawal ends. The buyer's first-booking lock comes
 * before the order row, as in every payment transition, because a full
 * withdrawal gives their invitation back.
 */
export const lockPassOrderForWithdrawal = Effect.fn(
  "lockPassOrderForWithdrawal"
)(function* (contractId: string) {
  const id = decodePassWithdrawalOrderId(contractId);
  if (Option.isNone(id)) return undefined;
  const { db } = yield* WorkspaceTransaction;
  const passOrder = and(
    eq(orders.id, id.value),
    eq(orders.kind, "pass-purchase")
  );
  const [buyer] = yield* db
    .select({ dotyposCustomerId: orders.dotyposCustomerId })
    .from(orders)
    .where(passOrder);
  if (!buyer) return undefined;
  yield* ReferralInvitationLedger.lockFirstBooking({
    dotyposCustomerId: buyer.dotyposCustomerId,
    records: "nothing",
  });
  const [order] = yield* db
    .select({ id: orders.id })
    .from(orders)
    .where(passOrder)
    .for("no key update");
  if (!order) return undefined;
  // Read after waiting for the order so a concurrent operator change is visible.
  const [pending] = yield* db
    .select({ id: orders.id })
    .from(orders)
    .where(and(eq(orders.id, order.id), hasPendingPassChange(db, order.id)));
  return pending ? undefined : order.id;
});

export const sameRefundBasis = (
  left: WithdrawalRefundBasis,
  right: WithdrawalRefundBasis
) =>
  left.kind === "full"
    ? right.kind === "full"
    : right.kind === "partial" &&
      left.unit === right.unit &&
      left.unstarted === right.unstarted &&
      left.total === right.total;

/** Keeps a larger outstanding or already reconciled refund on the payment. */
export const markPassWithdrawalRefund = Effect.fn("markPassWithdrawalRefund")(
  function* (
    attemptId: PaymentAttemptId,
    refund: Money,
    submittedAt: Temporal.Instant
  ) {
    if (refund.value <= 0) return;
    const { db } = yield* WorkspaceTransaction;
    // A separate refund obligation on the same payment may already be larger.
    const target = sql`case
    when ${paymentAttempts.refundState} = 'required' and ${paymentAttempts.refundTargetValue} is null
    then ${paymentAttempts.amountValue}
    else greatest(coalesce(${paymentAttempts.refundTargetValue}, 0), ${refund.value})
  end`;
    yield* db
      .update(paymentAttempts)
      .set({
        refundState: sql`case when ${paymentAttempts.refundedAmountValue} >= ${target} then 'refunded' else 'required' end`,
        refundTargetValue: target,
        updatedAt: submittedAt,
      })
      .where(
        and(
          eq(paymentAttempts.id, attemptId),
          ne(paymentAttempts.provider, "internal")
        )
      );
  }
);
