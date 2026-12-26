import {
  getReferralInvitationLabel,
  getReferralReferrerLabel,
} from "./referral-benefits";
import {
  makeReferralInvitationCandidate as invitationCandidate,
  makeReferralReferrerCandidate as referrerCandidate,
} from "./referral-candidates";

export const makeReferralInvitationCandidate = (
  input: Parameters<typeof invitationCandidate>[0]
) => invitationCandidate(input, getReferralInvitationLabel);

export const makeReferralReferrerCandidate = (
  input: Parameters<typeof referrerCandidate>[0]
) => referrerCandidate(input, getReferralReferrerLabel);
