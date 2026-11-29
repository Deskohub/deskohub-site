import { Data } from "effect";
import type { DiscountCodeId, VoucherId } from "./persistence-contracts";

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
