import "server-only";

import {
  ownedUnlimitedAutoRenewals,
  unlimitedRenewalIntentOpen,
} from "@deskohub/workspace-backend/features/passes/backend/unlimited-auto-renewals";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  unlimitedAutoRenewalAuthorizations as authorizations,
  orders,
  passPurchases,
} from "@/db/schema";
import { CustomerAccountSections } from "@/features/account/backend/customer-account-sections";
import type { CustomerAccountId } from "@/features/account/customer-account";
import type { OrderId } from "@/features/order";
import { currentInstant } from "@/shared/utils/temporal";

export const cancelUnlimitedAutoRenewal = Effect.fn(
  "cancelUnlimitedAutoRenewal"
)(function* (accountId: CustomerAccountId, orderId: OrderId) {
  const accounts = yield* CustomerAccountSections;
  const { db, transaction } = yield* WorkspaceDatabase;
  return yield* accounts.withActiveAccount(
    accountId,
    transaction(
      Effect.gen(function* () {
        // Payment and pass lifecycle mutations lock this row before changing the pass.
        const [order] = yield* db
          .select({ id: orders.id })
          .from(orders)
          .innerJoin(passPurchases, eq(passPurchases.id, orders.id))
          .where(
            and(
              eq(orders.id, orderId),
              eq(orders.kind, "pass-purchase"),
              eq(passPurchases.buyerAccountId, accountId),
              eq(passPurchases.holderAccountId, accountId)
            )
          )
          .for("no key update", { of: orders });
        if (!order) return "unavailable" as const;
        const query = yield* ownedUnlimitedAutoRenewals(accountId, orderId);
        const [renewal] = yield* query;
        if (!renewal) return "unavailable" as const;
        if (!renewal.cancelledAt && !renewal.prepaidSuccessorOrderId) {
          const cancelledAt = yield* currentInstant;
          yield* db
            .update(authorizations)
            .set({ cancelledAt })
            .where(
              and(
                eq(authorizations.paymentAttemptId, renewal.paymentAttemptId),
                unlimitedRenewalIntentOpen
              )
            );
        }
        return "cancelled" as const;
      })
    ),
    { passPurchaseOrderId: orderId }
  );
});
