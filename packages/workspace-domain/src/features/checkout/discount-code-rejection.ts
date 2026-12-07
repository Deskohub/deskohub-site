import { Schema } from "effect";

export const discountCodeRejectionSchema = Schema.Literals([
  "unavailable",
  "referral-already-attributed",
  "referral-ineligible",
  "automated-request",
]);

/** Why the Pay page's code box refused a submitted code. */
export type DiscountCodeRejection = typeof discountCodeRejectionSchema.Type;
