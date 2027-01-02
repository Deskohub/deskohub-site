import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { Effect } from "effect";
import { PromotionClaims } from "../../discounts/promotion-claims";
import { ReferralInvitationLedger } from "../../referrals/referral-invitation-ledger";

/**
 * Gives back the discount code, voucher and first-booking invitation a paid
 * attempt used, after the customer withdrew in full from what it paid for:
 * they paid nothing in the end, so the promotions count as unused. Claims
 * already given back stay as they are. Runs in the caller's transaction,
 * under the customer's `ReferralInvitationLedger.lockFirstBooking`.
 */
export const releaseWithdrawnPromotions = Effect.fn(
  "releaseWithdrawnPromotions"
)(
  function* (input: {
    readonly paymentAttemptId: PaymentAttemptId;
    readonly releasedAt: Temporal.Instant;
  }) {
    const release = {
      ...input,
      releaseReason: "customer_withdrawal",
      reversesRedemption: true,
    };
    yield* PromotionClaims.release(release);
    yield* ReferralInvitationLedger.release(release);
  },
  // Only a redeemed claim can refuse a release, and this one reverses it.
  Effect.catchTag("DiscountClaimError", Effect.die)
);
