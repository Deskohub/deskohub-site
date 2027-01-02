import { Data, type Effect } from "effect";
import { orderIdSchema } from "@/features/order";
import type { listHeldUnlimitedPasses } from "@/features/passes/backend/held-unlimited-passes";
import { plainDateStringSchema } from "@/shared/utils/temporal";

export class PassReadFailure extends Data.TaggedError("PassReadFailure") {}
export type HeldUnlimitedPass = Effect.Success<
  ReturnType<typeof listHeldUnlimitedPasses>
>[number];

export const unlimitedPass = (
  overrides: Pick<HeldUnlimitedPass, "buyerAccountId"> &
    Partial<HeldUnlimitedPass>
): HeldUnlimitedPass => ({
  orderId: orderIdSchema.make(crypto.randomUUID()),
  tier: "open-space",
  validFrom: plainDateStringSchema.make("2099-07-20"),
  validUntil: plainDateStringSchema.make("2099-08-19"),
  accessEndsOn: null,
  status: "active",
  paidAt: Temporal.Instant.from("2099-07-01T10:00:00Z"),
  grantedAt: Temporal.Instant.from("2099-07-01T10:00:00Z"),
  paymentState: "paid",
  fulfillmentState: "fulfilled",
  giftClaimedAt: null,
  autoRenew: false,
  renewalOverlaps: false,
  autoRenewalInProgress: false,
  ...overrides,
});
