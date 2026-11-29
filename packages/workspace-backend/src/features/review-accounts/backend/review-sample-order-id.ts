import { createHash } from "node:crypto";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";

const sampleOrderIdPrefix = "review-sample-";

/** Whether an order ID names a sample, so only those need a sample lookup. */
export const isReviewSampleOrderId = (orderId: WorkspaceReservationId) =>
  orderId.startsWith(sampleOrderIdPrefix);

/** The order ID of one sample, stable per account and sample. */
export const reviewSampleOrderId = (
  accountId: CustomerAccountId,
  sample: string
) =>
  workspaceReservationIdSchema.make(
    `${sampleOrderIdPrefix}${createHash("sha256")
      .update(
        ["deskohub-workspace/review-sample", accountId, sample].join("\0")
      )
      .digest("base64url")
      .slice(0, 22)}`
  );
