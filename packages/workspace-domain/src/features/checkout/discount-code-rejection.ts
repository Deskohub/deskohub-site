import { Match, Schema } from "effect";
import type { CheckoutUnavailableReason } from "./checkout-unavailable-reason";

export const discountCodeRejectionSchema = Schema.Literals([
  "unavailable",
  "not-checked",
  "payment-in-progress",
  "referral-already-attributed",
  "referral-ineligible",
  "automated-request",
]);

/**
 * Why the Pay page's code box refused a code change. `unavailable` is a
 * verdict on the code; `not-checked` and `payment-in-progress` say nothing
 * about it, so the customer can try the same code again.
 */
export type DiscountCodeRejection = typeof discountCodeRejectionSchema.Type;

/**
 * Why a code change left the order as it was, whether or not a replacement
 * Pay state was signed for it.
 */
type RefusedDiscountCodeChange =
  | { readonly status: "already_attributed" }
  | { readonly status: "ineligible" }
  | {
      readonly status: "unavailable";
      readonly reason:
        | "code"
        | "code_already_applied"
        | "provider"
        | "price_review_pending";
    }
  | {
      readonly status: "unavailable";
      readonly reason: "checkout";
      readonly checkoutReason:
        | "payment_in_progress"
        | CheckoutUnavailableReason;
    };

/** What the code box says about a refused code change. */
export const getDiscountCodeRejection = (
  refused: RefusedDiscountCodeChange
): DiscountCodeRejection => {
  if (refused.status === "already_attributed") {
    return "referral-already-attributed";
  }
  if (refused.status === "ineligible") return "referral-ineligible";
  return Match.value(refused).pipe(
    Match.discriminatorsExhaustive("reason")({
      code: () => "unavailable" as const,
      code_already_applied: () => "unavailable" as const,
      provider: () => "not-checked" as const,
      price_review_pending: () => "not-checked" as const,
      checkout: ({ checkoutReason }) =>
        checkoutReason === "payment_in_progress"
          ? ("payment-in-progress" as const)
          : ("not-checked" as const),
    })
  );
};
