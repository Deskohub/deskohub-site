import "server-only";

import { findOwnedPassPurchaseOrder } from "@deskohub/workspace-backend/features/passes/backend/owned-pass-purchase-order";
import { Effect } from "effect";
import type { orders, passPurchases } from "@/db/schema";
import { CurrentCustomerAccount } from "@/features/account/backend/current-customer-account";
import type { CustomerAccountId } from "@/features/account/customer-account";
import type { OrderId } from "@/features/order";
import { getPassPurchaseStatusPath } from "../routes";

export { findOwnedPassPurchaseOrder };

export const hasPassPurchasePaymentStarted = (
  order: Pick<
    typeof orders.$inferSelect,
    "paymentState" | "activePaymentAttemptId"
  >
) =>
  order.paymentState !== "not_started" || order.activePaymentAttemptId !== null;

export const findOwnedEntryPackOrder = Effect.fn("findOwnedEntryPackOrder")(
  function* (orderId: OrderId, buyerAccountId: CustomerAccountId) {
    const entry = yield* findOwnedPassPurchaseOrder(
      orderId,
      buyerAccountId,
      "entry-pack"
    );
    if (entry && entry.purchase.entryCount !== null) {
      return {
        ...entry,
        purchase: { ...entry.purchase, entryCount: entry.purchase.entryCount },
      };
    }
  }
);

export const readOwnedPassPurchaseStatusPath = Effect.fn(
  "passes.readOwnedPurchaseStatusPath"
)(function* (
  orderId: OrderId,
  buyerAccountId: CustomerAccountId,
  productKind: typeof passPurchases.$inferSelect.product
) {
  const owned = yield* findOwnedPassPurchaseOrder(
    orderId,
    buyerAccountId,
    productKind
  );
  if (owned && hasPassPurchasePaymentStarted(owned.order)) {
    return getPassPurchaseStatusPath(owned.purchase.locale, owned.order.id);
  }
});

/** The issued locale is visible only to the active, verified buyer. */
export const readOwnedPassPurchaseOrderLocale = Effect.fn(
  "readOwnedPassPurchaseOrderLocale"
)(function* (
  orderId: OrderId,
  product: typeof passPurchases.$inferSelect.product
) {
  const current = yield* CurrentCustomerAccount;
  const session = yield* current.requireActive.pipe(
    Effect.catchTag("CustomerAccountAccessError", (error) =>
      error.reason === "unavailable" ? Effect.fail(error) : Effect.undefined
    )
  );
  if (!session) return undefined;
  const entry = yield* findOwnedPassPurchaseOrder(
    orderId,
    session.accountId,
    product
  );
  return entry?.purchase.locale;
});
