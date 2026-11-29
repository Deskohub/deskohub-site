import { Data } from "effect";
import type { DiscountId } from "./contracts";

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
