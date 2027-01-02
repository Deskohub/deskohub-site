import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { orders, passPurchases, paymentAttempts } from "../../../db/schema";

/**
 * Pass purchases placed by a customer checkout, never by a scheduled renewal.
 * Use in SQL queries that look for orders the buyer's checkout may pick up,
 * continue, supersede, or void.
 */
export const isCustomerCheckoutPassPurchase = isNull(
  passPurchases.renewalAgreementId
);

/**
 * Whether the buyer's checkout may pick up, continue, reprice, pay, supersede,
 * or void this purchase. Scheduled renewals own their own orders and run
 * outside customer checkout.
 */
export const canCustomerContinuePassPurchase = (
  purchase: Pick<typeof passPurchases.$inferSelect, "renewalAgreementId">
) => purchase.renewalAgreementId === null;

export const findOwnedPassPurchaseOrder = Effect.fn(
  "findOwnedPassPurchaseOrder"
)(function* (
  orderId: OrderId,
  buyerAccountId: CustomerAccountId,
  product: typeof passPurchases.$inferSelect.product
) {
  const { db } = yield* WorkspaceDatabase;
  const [entry] = yield* db
    .select({
      order: orders,
      purchase: passPurchases,
      activeAttempt: {
        state: paymentAttempts.state,
        refundState: paymentAttempts.refundState,
      },
    })
    .from(passPurchases)
    .innerJoin(orders, eq(orders.id, passPurchases.id))
    .leftJoin(
      paymentAttempts,
      and(
        eq(paymentAttempts.id, orders.activePaymentAttemptId),
        eq(paymentAttempts.orderId, orders.id)
      )
    )
    .where(
      and(
        eq(passPurchases.id, orderId),
        eq(passPurchases.product, product),
        eq(passPurchases.buyerAccountId, buyerAccountId),
        eq(orders.kind, "pass-purchase")
      )
    );
  return entry;
});
