import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import {
  makeReferralInvitationCandidate as invitationCandidate,
  makeReferralReferrerCandidate as referrerCandidate,
} from "./referral-candidates";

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
