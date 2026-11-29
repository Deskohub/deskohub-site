import type { DiscountProviderError } from "@deskohub/workspace-domain/features/discounts/discount-provider-error";
import { Data, Match } from "effect";
import type { DiscountId } from "./contracts";
import type { DiscountCodeId, VoucherId } from "./persistence-contracts";
import type { DiscountClaimInstruction } from "./provider";

export type DiscountCalculationFailureReason =
  | "invalid_discountable_subtotal"
  | "currency_mismatch"
  | "exponent_mismatch";

export class DiscountCalculationError extends Data.TaggedError(
  "DiscountCalculationError"
)<{
  readonly reason: DiscountCalculationFailureReason;
  readonly message: string;
  readonly discountId?: DiscountId;
  readonly cause?: unknown;
}> {}

export type PromotionCodeUnavailableReason =
  | "invalid_syntax"
  | "feature_disabled"
  | "unknown_code"
  | "inactive"
  | "not_started"
  | "expired"
  | "usage_limit_reached"
  | "already_redeemed"
  | "claim_conflict"
  | "customer_ineligible"
  | "product_ineligible"
  | "service_date_ineligible"
  | "no_eligible_subtotal";

export class PromotionCodeUnavailableError extends Data.TaggedError(
  "PromotionCodeUnavailableError"
)<{
  readonly reason: PromotionCodeUnavailableReason;
  readonly message: string;
  readonly codeId?: DiscountCodeId | VoucherId;
  readonly cause?: unknown;
}> {}

export { DiscountProviderError } from "@deskohub/workspace-domain/features/discounts/discount-provider-error";

/**
 * A discount the customer was already shown could be neither affirmed nor
 * shown to be gone, because a provider failed or returned incomplete data.
 * Checkout must neither drop nor apply it; the customer retries instead.
 */
export class DiscountAffirmationUnavailableError extends Data.TaggedError(
  "DiscountAffirmationUnavailableError"
)<{
  readonly message: string;
  readonly discountIds: readonly DiscountId[];
}> {}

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

export type DiscountResolutionError =
  | DiscountCalculationError
  | PromotionCodeUnavailableError
  | DiscountProviderError;
