import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import {
  currentInstant,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, asc, eq, isNotNull, notInArray, or } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { orders, passPurchases } from "../../../db/schema";
import { isPassAutoRenewalRunning } from "./unlimited-auto-renewals";
import { hasUnlimitedRenewalOverlap } from "./unlimited-pass-window";

export const listHeldUnlimitedPasses = Effect.fn("listHeldUnlimitedPasses")(
  function* (accountId: CustomerAccountId) {
    const { db } = yield* WorkspaceDatabase;
    const today = plainDateStringSchema.make(
      getCurrentWorkspaceDate(yield* currentInstant).toString()
    );
    return yield* db
      .select({
        orderId: passPurchases.id,
        tier: passPurchases.tier,
        buyerAccountId: passPurchases.buyerAccountId,
        autoRenew: passPurchases.autoRenew,
        validFrom: passPurchases.validFrom,
        validUntil: passPurchases.validUntil,
        accessEndsOn: passPurchases.accessEndsOn,
        status: passPurchases.status,
        paidAt: orders.paidAt,
        grantedAt: orders.fulfilledAt,
        paymentState: orders.paymentState,
        fulfillmentState: orders.fulfillmentState,
        giftClaimedAt: passPurchases.giftClaimedAt,
        renewalOverlaps: hasUnlimitedRenewalOverlap,
        autoRenewalInProgress: isPassAutoRenewalRunning(
          db,
          passPurchases.id,
          today
        ),
      })
      .from(passPurchases)
      .innerJoin(orders, eq(orders.id, passPurchases.id))
      .where(
        and(
          eq(passPurchases.product, "unlimited"),
          eq(passPurchases.holderAccountId, accountId),
          or(
            eq(passPurchases.buyerAccountId, accountId),
            isNotNull(passPurchases.giftClaimedAt)
          ),
          eq(orders.kind, "pass-purchase"),
          or(
            isNotNull(orders.paidAt),
            and(
              eq(orders.paymentState, "complimentary"),
              eq(orders.fulfillmentState, "fulfilled")
            )
          ),
          notInArray(passPurchases.status, ["pending_payment", "void"])
        )
      )
      .orderBy(asc(passPurchases.validFrom), asc(passPurchases.id));
  }
);
