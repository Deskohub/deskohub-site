import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { currentInstant } from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  unlimitedAutoRenewalAuthorizations as authorizations,
  orders,
  passPurchases,
} from "../../../db/schema";
import { CustomerAccountSections } from "../../account/backend/customer-account-sections";
import { requireVerifiedSession } from "../../account/backend/verified-customer-session";
import {
  ownedUnlimitedAutoRenewals,
  unlimitedRenewalIntentOpen,
} from "./unlimited-auto-renewals";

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
          const today = getCurrentWorkspaceDate(cancelledAt);
          if (Temporal.PlainDate.compare(renewal.nextRenewalOn, today) <= 0) {
            return "unavailable" as const;
          }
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

/**
 * Stops the verified session's own Unlimited Pass renewal. A pending
 * deletion is refused by the section's recheck under the account lock.
 */
export const cancelSessionUnlimitedAutoRenewal = (orderId: OrderId) =>
  Effect.flatMap(requireVerifiedSession, ({ accountId }) =>
    cancelUnlimitedAutoRenewal(accountId, orderId)
  );
