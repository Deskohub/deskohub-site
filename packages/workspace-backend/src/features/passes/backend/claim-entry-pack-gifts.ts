import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  plainDateStringSchema,
  temporalInstantToPlainDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { and, eq, gt, inArray, isNull, lt, ne, or } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { orders, passPurchases } from "../../../db/schema";
import { hasVerifiedActiveLogin } from "../../account/backend/verified-active-login";
import { hasClaimablePassOrder } from "./entry-pack-payment-eligibility";
export const claimEntryPackGifts = Effect.fn("claimEntryPackGifts")(function* (
  accountId: CustomerAccountId,
  signedInAt: Temporal.Instant
) {
  const { db } = yield* WorkspaceDatabase;
  const signedInOn = plainDateStringSchema.make(
    temporalInstantToPlainDate({
      instant: signedInAt,
      timeZone: workspaceSiteConstants.location.timeZone,
    }).toString()
  );
  yield* db
    .update(passPurchases)
    .set({ giftClaimedAt: signedInAt })
    .where(
      and(
        eq(passPurchases.holderAccountId, accountId),
        ne(passPurchases.buyerAccountId, accountId),
        isNull(passPurchases.giftClaimedAt),
        eq(passPurchases.status, "active"),
        or(isNull(passPurchases.giftIssuedAt), hasClaimablePassOrder(db)),
        gt(passPurchases.validUntil, signedInOn),
        hasVerifiedActiveLogin(db, accountId),
        inArray(
          passPurchases.id,
          db
            .select({ id: orders.id })
            .from(orders)
            .where(
              and(
                eq(orders.kind, "pass-purchase"),
                inArray(orders.paymentState, ["paid", "complimentary"]),
                or(
                  lt(passPurchases.giftIssuedAt, signedInAt),
                  and(
                    isNull(passPurchases.giftIssuedAt),
                    lt(orders.paidAt, signedInAt)
                  )
                )
              )
            )
        )
      )
    );
});
