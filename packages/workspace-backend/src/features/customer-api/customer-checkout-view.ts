import type { CustomerCheckout } from "@deskohub/workspace-customer-api";
import type { PayStateCheckoutView } from "../checkout/backend/checkout/pay-state-checkout-view";
import { toCustomerCheckoutSummary } from "./customer-checkout-summary";

/**
 * A hold's end as customer answers carry it: the instant, and the time left
 * until it, rounded up.
 */
export const customerHoldEnd = (holdExpiresAt: string) => ({
  holdExpiresAt,
  holdRemainingSeconds: Math.ceil(
    Temporal.Now.instant()
      .until(Temporal.Instant.from(holdExpiresAt))
      .total("seconds")
  ),
});

/**
 * The checkout a Pay state's view describes, with its token and what the
 * request changed about the client's referral code.
 */
export const toCustomerCheckout = (
  view: PayStateCheckoutView,
  payStateToken: string,
  facts: Pick<
    CustomerCheckout,
    "referralApplied" | "rememberReferralCode" | "rememberedReferralCodeUsed"
  > = {}
): CustomerCheckout => ({
  status: view.changedKeys === undefined ? "ready" : "price_review",
  orderId: view.orderId,
  payStateToken,
  expiresAt: view.expiresAt,
  ...customerHoldEnd(view.holdExpiresAt),
  summary: toCustomerCheckoutSummary(view.summary),
  ...(view.appliedDiscountCode !== undefined && {
    appliedDiscountCode: view.appliedDiscountCode,
  }),
  ...(view.changedKeys !== undefined && {
    priceReview: { changedKeys: view.changedKeys },
  }),
  earlyPerformanceConsent: view.earlyPerformanceConsent,
  ...(view.people !== undefined && {
    people: {
      contactAttends: view.people.contactAttends,
      invitees: [...view.people.invitees],
    },
  }),
  ...(facts.referralApplied && { referralApplied: true }),
  ...(facts.rememberReferralCode !== undefined && {
    rememberReferralCode: facts.rememberReferralCode,
  }),
  ...(facts.rememberedReferralCodeUsed && {
    rememberedReferralCodeUsed: true,
  }),
});
