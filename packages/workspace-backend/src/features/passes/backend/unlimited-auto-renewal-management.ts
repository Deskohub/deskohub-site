import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  currentInstant,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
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
import { sendUnlimitedAutoRenewalCancellationEmail } from "./unlimited-auto-renewal-cancellation-email";
import {
  ownedUnlimitedAutoRenewals,
  unlimitedRenewalIntentOpen,
} from "./unlimited-auto-renewals";

const stopUnlimitedAutoRenewal = Effect.fn("stopUnlimitedAutoRenewal")(
  function* (accountId: CustomerAccountId, orderId: OrderId) {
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
          if (!order) return { status: "unavailable" as const };
          const query = yield* ownedUnlimitedAutoRenewals(accountId, orderId);
          const [renewal] = yield* query;
          // A replacement may have its own renewal. An old dialog cannot stop it.
          if (!renewal || renewal.prepaidSuccessorOrderId)
            return { status: "unavailable" as const };
          if (!renewal.cancelledAt) {
            const cancelledAt = yield* currentInstant;
            const today = getCurrentWorkspaceDate(cancelledAt);
            if (Temporal.PlainDate.compare(renewal.nextRenewalOn, today) <= 0) {
              return { status: "unavailable" as const };
            }
            const [changed] = yield* db
              .update(authorizations)
              .set({ cancelledAt })
              .where(
                and(
                  eq(authorizations.paymentAttemptId, renewal.paymentAttemptId),
                  unlimitedRenewalIntentOpen
                )
              )
              .returning({ paymentAttemptId: authorizations.paymentAttemptId });
            if (!changed) {
              // Settlement can replace the authorization while this update waits.
              // Only a prior cancellation of this same intent is idempotent.
              const [current] = yield* query;
              if (
                current?.paymentAttemptId === renewal.paymentAttemptId &&
                current.cancelledAt &&
                !current.prepaidSuccessorOrderId
              )
                return { status: "already-cancelled" as const };
              return { status: "unavailable" as const };
            }
            const end = Temporal.PlainDate.from(
              renewal.accessEndsOn ?? renewal.validUntil
            );
            const lastPaidDay = plainDateStringSchema.make(
              end.subtract({ days: 1 }).toString()
            );
            return {
              status: "cancelled" as const,
              orderId: renewal.orderId,
              paymentAttemptId: renewal.paymentAttemptId,
              cancelledAt,
              lastPaidDay,
              locale: renewal.locale,
            };
          }
          return { status: "already-cancelled" as const };
        })
      ),
      { passPurchaseOrderId: orderId }
    );
  }
);

export const cancelUnlimitedAutoRenewal = Effect.fn(
  "cancelUnlimitedAutoRenewal"
)(function* (accountId: CustomerAccountId, orderId: OrderId) {
  const result = yield* stopUnlimitedAutoRenewal(accountId, orderId);
  return result.status === "unavailable"
    ? ("unavailable" as const)
    : ("cancelled" as const);
});

/**
 * Stops the verified session's own Unlimited Pass renewal and sends a
 * timestamped transactional confirmation email when the renewal transitions
 * from open to cancelled. A pending deletion is refused by the section's
 * recheck under the account lock.
 */
export const cancelSessionUnlimitedAutoRenewal = Effect.fn(
  "cancelSessionUnlimitedAutoRenewal"
)(function* (orderId: OrderId) {
  const session = yield* requireVerifiedSession;
  const result = yield* stopUnlimitedAutoRenewal(session.accountId, orderId);
  if (result.status === "unavailable") return "unavailable" as const;

  if (result.status === "cancelled") {
    yield* sendUnlimitedAutoRenewalCancellationEmail({
      orderId: result.orderId,
      paymentAttemptId: result.paymentAttemptId,
      recipient: {
        email: session.email,
        ...(session.displayName && { name: session.displayName }),
      },
      locale: session.localePreference ?? result.locale,
      cancelledAt: result.cancelledAt,
      lastPaidDay: result.lastPaidDay,
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning(
          "Failed to send Unlimited auto-renewal cancellation confirmation email.",
          { orderId: result.orderId, errorTag: error._tag }
        )
      )
    );
  }

  return "cancelled" as const;
});
