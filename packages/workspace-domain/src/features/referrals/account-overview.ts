import type { Brand } from "effect";
import { defaultWorkspaceCurrencyCode } from "../../shared/money/currencies";
import type { Money } from "../../shared/money/money";

import { referralInvitationDiscountBasisPoints } from "./program";
import { formatReferrerDiscountPercentage } from "./referrer-discount";

type ReferralCode = string & Brand.Brand<"ReferralCode">;

export type ReferralAccountSummary = {
  readonly code: ReferralCode;
  /** Every customer who joined with this customer's referral. */
  readonly inviteeCount: number;
  /** Invited customers who currently count toward the referrer discount. */
  readonly eligibleInviteeCount: number;
  /** Exact percentage represented as a canonical decimal, without a percent sign. */
  readonly discount: string;
  /**
   * Referral discounts applied to this customer's own paid bookings, less
   * the refunded share of each payment, one positive total per currency,
   * ordered by currency code. Empty when referrals have saved nothing yet.
   */
  readonly savings: readonly Money[];
};

/**
 * The account referral summary with the customer's absolute share link and
 * the programme's discounts: per eligible invitee and for the invitee.
 */
export type ReferralAccountOverview = {
  readonly summary: ReferralAccountSummary;
  readonly shareUrl: string;
  /**
   * The referrer discount one eligible invitee earns, as an exact
   * percentage in canonical decimal form, like `summary.discount`.
   */
  readonly discountPerInvitee: string;
  /**
   * The discount an invited customer gets on their first booking, as an
   * exact percentage in the same form.
   */
  readonly invitationDiscount: string;
  /** The currency savings are counted in while there are none yet. */
  readonly savingsCurrency: string;
};

export const referralCodeQueryParam = "ref";

/** A locale-free share link so navigation can select the recipient's language. */
export const getReferralShareUrl = (code: ReferralCode, origin: URL) =>
  new URL(
    `/account?${new URLSearchParams({ [referralCodeQueryParam]: code })}`,
    origin
  ).href;

export const referralAccountOverview = (
  summary: ReferralAccountSummary,
  origin: URL
): ReferralAccountOverview => ({
  summary,
  shareUrl: getReferralShareUrl(summary.code, origin),
  discountPerInvitee: formatReferrerDiscountPercentage(1),
  invitationDiscount: String(referralInvitationDiscountBasisPoints / 100),
  savingsCurrency: defaultWorkspaceCurrencyCode,
});
