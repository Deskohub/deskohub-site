import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { and, eq } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { reviewAccountHolds } from "../../../db/schema";
import {
  isReviewSampleOrderId,
  reviewSampleOrderId,
} from "./review-sample-order-id";

export const makeReviewSandboxOwnership = Effect.map(
  WorkspaceDatabase,
  ({ db }) =>
    Effect.fn("ReviewSandbox.isOrderOf")(function* ({
      accountId,
      orderId,
    }: {
      readonly accountId: CustomerAccountId;
      readonly orderId: WorkspaceReservationId;
    }) {
      if (isReviewSampleOrderId(orderId)) {
        return (
          orderId === reviewSampleOrderId(accountId, "past-cowork-day") ||
          orderId === reviewSampleOrderId(accountId, "upcoming-meeting-room")
        );
      }
      const [hold] = yield* db
        .select({ id: reviewAccountHolds.id })
        .from(reviewAccountHolds)
        .where(
          and(
            eq(reviewAccountHolds.id, orderId),
            eq(reviewAccountHolds.accountId, accountId)
          )
        )
        .limit(1);
      return hold !== undefined;
    })
);
