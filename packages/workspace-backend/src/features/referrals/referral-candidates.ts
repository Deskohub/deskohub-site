import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { PromotionCodeId } from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import { referralInvitationDiscountBasisPoints } from "@deskohub/workspace-domain/features/referrals/program";
import {
  calculateReferrerDiscountAmount,
  formatReferrerDiscountPercentage,
} from "@deskohub/workspace-domain/features/referrals/referrer-discount";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { staffLocale } from "@deskohub/workspace-domain/shared/staff-locale";
import type { DiscountCandidate } from "../discounts/provider";
import {
  getReferralBenefitIds,
  invitationNamespace,
  referrerNamespace,
} from "./referral-pricing";

/** The invited customer's 15% first-booking candidate and its claim. */
export const makeReferralInvitationCandidate = (
  input: {
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly locale: Locale;
    readonly referral: {
      readonly referrerDotyposCustomerId: DotyposCustomerId;
      readonly promotionCodeId: PromotionCodeId;
    };
  },
  invitationLabel: (locale: Locale) => string
): DiscountCandidate => ({
  discount: {
    id: getReferralBenefitIds(input.dotyposCustomerId).invitation,
    label: invitationLabel(input.locale),
    staffLabel: invitationLabel(staffLocale),
    adjustment: {
      kind: "percentage" as const,
      basisPoints: referralInvitationDiscountBasisPoints,
    },
  },
  provenance: {
    providerNamespace: invitationNamespace,
    providerReference: input.referral.promotionCodeId,
    details: {
      referralInvitation: {
        invitedDotyposCustomerId: input.dotyposCustomerId,
        referrerDotyposCustomerId: input.referral.referrerDotyposCustomerId,
        promotionCodeId: input.referral.promotionCodeId,
      },
    },
  },
  claim: {
    kind: "referral_invitation" as const,
    invitedDotyposCustomerId: input.dotyposCustomerId,
    referrerDotyposCustomerId: input.referral.referrerDotyposCustomerId,
    promotionCodeId: input.referral.promotionCodeId,
  },
});

/**
 * The referrer's fixed-money candidate on the exact remaining subtotal, or
 * `undefined` without eligible invitees or when it rounds to nothing.
 */
export const makeReferralReferrerCandidate = (
  input: {
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly locale: Locale;
    readonly eligibleInviteeCount: number;
    readonly remainingSubtotal: Money;
  },
  referrerLabel: (locale: Locale, count: number) => string
): DiscountCandidate | undefined => {
  const count = input.eligibleInviteeCount;
  if (count === 0) return undefined;
  const amount = calculateReferrerDiscountAmount({
    eligibleInviteeCount: count,
    remainingSubtotal: input.remainingSubtotal,
  });
  if (amount.value === 0) return undefined;
  return {
    discount: {
      id: getReferralBenefitIds(input.dotyposCustomerId).referrer,
      label: referrerLabel(input.locale, count),
      staffLabel: referrerLabel(staffLocale, count),
      adjustment: { kind: "fixed" as const, amount },
    },
    provenance: {
      providerNamespace: referrerNamespace,
      providerReference: input.dotyposCustomerId,
      details: {
        referralReferrer: {
          referrerDotyposCustomerId: input.dotyposCustomerId,
          eligibleInviteeCount: count,
          discountPercentage: formatReferrerDiscountPercentage(count),
        },
      },
    },
  };
};
