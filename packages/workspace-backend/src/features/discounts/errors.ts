import type { DiscountId } from "@deskohub/workspace-domain/features/discounts/contracts";
import type { DiscountCalculationError } from "@deskohub/workspace-domain/features/discounts/discount-calculation-error";
import type { DiscountProviderError } from "@deskohub/workspace-domain/features/discounts/discount-provider-error";
import type { PromotionCodeUnavailableError } from "@deskohub/workspace-domain/features/discounts/promotion-code-unavailable";
import { Data } from "effect";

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

export type DiscountResolutionError =
  | DiscountCalculationError
  | PromotionCodeUnavailableError
  | DiscountProviderError;
