import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  eq,
  exists,
  isNull,
  ne,
  notExists,
  notInArray,
  or,
} from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import {
  orders,
  passPurchases,
  unlimitedAutoRenewalAuthorizations,
  workspaceReservations,
} from "../../../db/schema";
import { overlapsUnlimitedPassWindow } from "./unlimited-pass-window";

/**
 * The buyer's own Unlimited purchases that still hold places although nobody
 * is paying for them: drafts no payment was started for, and void purchases
 * whose days are not released yet. A purchase a scheduled renewal made is not
 * the buyer's to abandon.
 */
export const findUnfinishedUnlimitedDrafts = Effect.fn(
  "findUnfinishedUnlimitedDrafts"
)(function* (buyerAccountId: CustomerAccountId) {
  const { db } = yield* WorkspaceDatabase;
  return yield* db
    .select({ id: passPurchases.id })
    .from(passPurchases)
    .innerJoin(orders, eq(orders.id, passPurchases.id))
    .where(
      and(
        eq(passPurchases.buyerAccountId, buyerAccountId),
        eq(passPurchases.product, "unlimited"),
        or(
          and(
            eq(passPurchases.status, "pending_payment"),
            isNull(orders.activePaymentAttemptId),
            eq(orders.paymentState, "not_started")
          ),
          and(
            eq(passPurchases.status, "void"),
            exists(
              db
                .select({ id: workspaceReservations.id })
                .from(workspaceReservations)
                .where(
                  and(
                    eq(workspaceReservations.passId, passPurchases.id),
                    notInArray(workspaceReservations.reservationState, [
                      "cancelled",
                      "hold_expired",
                    ])
                  )
                )
            )
          )
        ),
        notExists(
          db
            .select({
              id: unlimitedAutoRenewalAuthorizations.paymentAttemptId,
            })
            .from(unlimitedAutoRenewalAuthorizations)
            .where(
              eq(
                unlimitedAutoRenewalAuthorizations.scheduledOrderId,
                passPurchases.id
              )
            )
        )
      )
    )
    .orderBy(passPurchases.createdAt, passPurchases.id);
});

/** The buyer's purchase for the same holder and days that is already being paid. */
export const findUnlimitedPurchaseBeingPaid = Effect.fn(
  "findUnlimitedPurchaseBeingPaid"
)(function* (input: {
  readonly buyerAccountId: CustomerAccountId;
  readonly holderAccountId: CustomerAccountId;
  readonly validFrom: PlainDate;
  readonly validUntil: PlainDate;
}) {
  const { db } = yield* WorkspaceDatabase;
  const [paying] = yield* db
    .select({ id: passPurchases.id })
    .from(passPurchases)
    .innerJoin(orders, eq(orders.id, passPurchases.id))
    .where(
      and(
        eq(passPurchases.buyerAccountId, input.buyerAccountId),
        eq(passPurchases.holderAccountId, input.holderAccountId),
        eq(passPurchases.status, "pending_payment"),
        ne(orders.paymentState, "not_started"),
        overlapsUnlimitedPassWindow(passPurchases, input, true)
      )
    )
    .limit(1);
  return paying?.id;
});
