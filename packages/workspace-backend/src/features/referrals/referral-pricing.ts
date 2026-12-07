import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { DiscountQuote } from "@deskohub/workspace-domain/features/discounts/contracts";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { Effect } from "effect";
import {
  appendDiscountCalculation,
  type DiscountCalculation,
} from "../discounts/calculator";
import { deriveOpaqueDiscountId } from "../discounts/opaque-discount-id";
import type { DiscountCandidate } from "../discounts/provider";

export const invitationNamespace = "referral-invitation";
export const referrerNamespace = "referral-referrer";

/**
 * The public discount IDs of a customer's own referral benefits. Stored
 * applications, savings, and signed quotes carry them, so they never change.
 */
export const getReferralBenefitIds = (
  dotyposCustomerId: DotyposCustomerId
) => ({
  invitation: deriveOpaqueDiscountId({
    providerNamespace: invitationNamespace,
    providerReference: dotyposCustomerId,
  }),
  referrer: deriveOpaqueDiscountId({
    providerNamespace: referrerNamespace,
    providerReference: dotyposCustomerId,
  }),
});

/** Both benefit IDs, invitation first, for filters and savings. */
export const listReferralBenefitIds = (
  dotyposCustomerId: DotyposCustomerId
) => {
  const { invitation, referrer } = getReferralBenefitIds(dotyposCustomerId);
  return [invitation, referrer];
};

/**
 * Prices the referral phase on a quote that already carries the ordinary and
 * customer discounts: the invitation first, then the referrer on the exact
 * subtotal the invitation leaves. A candidate that takes nothing adds no
 * application. The caller resolves each candidate and decides what a failed
 * resolution means.
 */
export const priceReferralBenefits = Effect.fn("ReferralBenefits.price")(
  function* <EI, RI, ER, RR>(input: {
    readonly baseQuote: DiscountQuote;
    readonly invitation: Effect.Effect<DiscountCandidate | undefined, EI, RI>;
    readonly referrer: (
      remainingSubtotal: Money
    ) => Effect.Effect<DiscountCandidate | undefined, ER, RR>;
  }) {
    const invitation = yield* input.invitation;
    const invited = yield* appendDiscountCalculation({
      baseQuote: input.baseQuote,
      candidates: invitation ? [invitation] : [],
    });
    const referrer = yield* input.referrer(invited.quote.discountedSubtotal);
    const referred = yield* appendDiscountCalculation({
      baseQuote: invited.quote,
      candidates: referrer ? [referrer] : [],
    });
    return {
      quote: referred.quote,
      applications: [...invited.applications, ...referred.applications],
    } satisfies DiscountCalculation;
  }
);
