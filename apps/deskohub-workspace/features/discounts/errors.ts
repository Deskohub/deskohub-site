import { Data, Match } from "effect";
import type { DiscountCodeId, VoucherId } from "./persistence-contracts";
import type { DiscountClaimInstruction } from "./provider";

export { DiscountAffirmationUnavailableError } from "@deskohub/workspace-backend/features/discounts/errors";
export { DiscountCalculationError } from "@deskohub/workspace-domain/features/discounts/discount-calculation-error";
export { DiscountProviderError } from "@deskohub/workspace-domain/features/discounts/discount-provider-error";
export { PromotionCodeUnavailableError } from "@deskohub/workspace-domain/features/discounts/promotion-code-unavailable";

export type DiscountClaimFailureReason =
  | "unknown_code"
  | "inactive"
  | "not_started"
  | "expired"
  | "usage_limit_reached"
  | "already_redeemed"
  | "customer_ineligible"
  | "product_ineligible"
  | "service_date_ineligible"
  | "malformed_configuration"
  | "claim_conflict"
  | "money_mismatch";

export class DiscountClaimError extends Data.TaggedError("DiscountClaimError")<{
  readonly operation: "reserve" | "redeem" | "release";
  readonly reason: DiscountClaimFailureReason;
  readonly message: string;
  readonly codeId?: DiscountCodeId | VoucherId;
  readonly cause?: unknown;
}> {
  /**
   * A failure of `claim`, naming its code or voucher; an invitation claim, or
   * none, names neither.
   */
  static forClaim = (
    operation: DiscountClaimError["operation"],
    reason: DiscountClaimFailureReason,
    message: string,
    claim?: DiscountClaimInstruction
  ) =>
    new DiscountClaimError({
      operation,
      reason,
      message,
      codeId: getClaimedPromotionId(claim),
    });
}

const getClaimedPromotionId = (claim: DiscountClaimInstruction | undefined) => {
  if (!claim) return undefined;
  return Match.value(claim).pipe(
    Match.discriminatorsExhaustive("kind")({
      discount_code: ({ codeId }) => codeId,
      voucher: ({ voucherId }) => voucherId,
      referral_invitation: () => undefined,
    })
  );
};
