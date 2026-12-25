import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import {
  currentInstant,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  unlimitedRenewalAgreements as agreements,
  passPurchases,
} from "../../../db/schema";
import { CustomerAccountSections } from "../../account/backend/customer-account-sections";
import { requireVerifiedSession } from "../../account/backend/verified-customer-session";
import { sendUnlimitedAutoRenewalCancellationEmail } from "./unlimited-auto-renewal-cancellation-email";
import { endRenewalForCustomer } from "./unlimited-auto-renewal-ledger";
import { isRenewalChargeUnderWay } from "./unlimited-auto-renewals";

const stopUnlimitedAutoRenewal = Effect.fn("stopUnlimitedAutoRenewal")(
  function* (accountId: CustomerAccountId, orderId: OrderId) {
    const accounts = yield* CustomerAccountSections;
    const { db, transaction } = yield* WorkspaceDatabase;
    return yield* accounts.withActiveAccount(
      accountId,
      transaction(
        Effect.gen(function* () {
          // Any pass of the agreement stops it. The agreement's row decides
          // between this and a renewal that starts its charge meanwhile.
          const [renewal] = yield* db
            .select({ agreement: agreements })
            .from(passPurchases)
            .innerJoin(
              agreements,
              eq(agreements.id, passPurchases.renewalAgreementId)
            )
            .where(
              and(
                eq(passPurchases.id, orderId),
                eq(agreements.accountId, accountId)
              )
            )
            .for("no key update", { of: agreements });
          const agreement = renewal?.agreement;
          // A replacement may have its own renewal. An old dialog cannot stop it.
          if (!agreement?.currentPassId || agreement.endReason === "replaced")
            return { status: "unavailable" as const };
          if (agreement.endedAt)
            return { status: "already-cancelled" as const };
          const cancelledAt = yield* currentInstant;
          yield* endRenewalForCustomer(agreement.id, cancelledAt);
          const [renewing] = yield* db
            .select({
              pass: passPurchases,
              isChargeUnderWay: isRenewalChargeUnderWay(db),
            })
            .from(agreements)
            .innerJoin(
              passPurchases,
              eq(passPurchases.id, agreements.currentPassId)
            )
            .where(eq(agreements.id, agreement.id));
          if (!renewing)
            return yield* Effect.die("The renewing pass is missing.");
          const { pass, isChargeUnderWay } = renewing;
          const end = Temporal.PlainDate.from(
            pass.accessEndsOn ?? pass.validUntil
          );
          return {
            status: "cancelled" as const,
            orderId: pass.id,
            paymentAttemptId: agreement.acceptedAttemptId,
            cancelledAt,
            lastPaidDay: plainDateStringSchema.make(
              end.subtract({ days: 1 }).toString()
            ),
            chargeUnderWay: isChargeUnderWay,
            locale: pass.locale,
          };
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
      chargeUnderWay: result.chargeUnderWay,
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
