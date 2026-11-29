import {
  makeReferralInvitationCandidate as invitationCandidate,
  makeReferralReferrerCandidate as referrerCandidate,
} from "@deskohub/workspace-backend/features/referrals/referral-candidates";
import { type Locale, m } from "@/features/i18n";

export const getReferralInvitationLabel = (locale: Locale) =>
  m.checkoutSummaryItemReferralInvitationDiscount({}, { locale });

export const getReferralReferrerLabel = (locale: Locale, count: number) =>
  m.checkoutSummaryItemReferralDiscount(
    { count: count.toString() },
    { locale }
  );

export const makeReferralInvitationCandidate = (
  input: Parameters<typeof invitationCandidate>[0]
) => invitationCandidate(input, getReferralInvitationLabel);

export const makeReferralReferrerCandidate = (
  input: Parameters<typeof referrerCandidate>[0]
) => referrerCandidate(input, getReferralReferrerLabel);

export {
  matchesReferrerFormula,
  recognizeCommittedReferralBenefit,
  recognizeReferralBenefit,
} from "@deskohub/workspace-backend/features/referrals/referral-benefit-recognition";
export {
  getReferralBenefitIds,
  listReferralBenefitIds,
  priceReferralBenefits,
} from "@deskohub/workspace-backend/features/referrals/referral-pricing";
