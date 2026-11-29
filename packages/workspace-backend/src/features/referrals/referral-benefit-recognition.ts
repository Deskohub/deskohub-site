import type { DotyposCustomerId } from "@deskohub/dotypos";
import type {
  AppliedDiscount,
  Discount,
  DiscountAdjustment,
} from "@deskohub/workspace-domain/features/discounts/contracts";
import {
  applyBasisPoints,
  isApplicationArithmeticConsistent,
} from "@deskohub/workspace-domain/features/discounts/discount-arithmetic";
import { referralInvitationDiscountBasisPoints } from "@deskohub/workspace-domain/features/referrals/program";
import { calculateReferrerDiscountAmount } from "@deskohub/workspace-domain/features/referrals/referrer-discount";
import { moneyEquals } from "@deskohub/workspace-domain/shared/money/money";
import { haveSameJsonEncoding } from "@deskohub/workspace-domain/shared/utils/json-equal";
import type { DiscountProvenance } from "../discounts/provider";
import {
  getReferralBenefitIds,
  invitationNamespace,
  referrerNamespace,
} from "./referral-pricing";

export type ReferralBenefitRecognition =
  | { readonly kind: "invitation"; readonly offersProgramRate: boolean }
  | { readonly kind: "referrer" }
  | { readonly kind: "other" };

/** Which of the customer's own referral benefits a discount presents. */
export const recognizeReferralBenefit = (input: {
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly discount: Discount;
}): ReferralBenefitRecognition => {
  const ids = getReferralBenefitIds(input.dotyposCustomerId);
  if (input.discount.id === ids.invitation) {
    return {
      kind: "invitation",
      offersProgramRate: offersInvitationRate(input.discount.adjustment),
    };
  }
  if (input.discount.id === ids.referrer) return { kind: "referrer" };
  return { kind: "other" };
};

export type CommittedReferralBenefitRecognition =
  | { readonly kind: "invitation"; readonly matchesProgram: boolean }
  | { readonly kind: "referrer"; readonly eligibleInviteeCount: number }
  | { readonly kind: "unrecognized" };

/**
 * Recognizes the customer's own referral benefit from the committed
 * snapshot: the commitment must hold this exact application, and its
 * provenance must name this customer. An invitation matches the program when
 * it takes exactly the invitation rate of its subtotal. A referrer carries
 * the committed eligible-invitee count.
 */
export const recognizeCommittedReferralBenefit = (input: {
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly application: AppliedDiscount;
  readonly committed:
    | {
        readonly application: AppliedDiscount;
        readonly provenance: DiscountProvenance;
      }
    | undefined;
}): CommittedReferralBenefitRecognition => {
  const { application, committed, dotyposCustomerId } = input;
  if (
    committed === undefined ||
    !haveSameJsonEncoding(committed.application, application)
  ) {
    return { kind: "unrecognized" };
  }
  const ids = getReferralBenefitIds(dotyposCustomerId);
  const { details, providerNamespace, providerReference } =
    committed.provenance;

  if (application.discount.id === ids.invitation) {
    return providerNamespace === invitationNamespace &&
      providerReference.length > 0 &&
      details !== undefined &&
      "referralInvitation" in details &&
      details.referralInvitation.invitedDotyposCustomerId === dotyposCustomerId
      ? {
          kind: "invitation",
          matchesProgram: takesExactInvitationRate(application),
        }
      : { kind: "unrecognized" };
  }

  if (
    application.discount.id === ids.referrer &&
    providerNamespace === referrerNamespace &&
    details !== undefined &&
    "referralReferrer" in details &&
    details.referralReferrer.referrerDotyposCustomerId === dotyposCustomerId
  ) {
    const count = details.referralReferrer.eligibleInviteeCount;
    return Number.isSafeInteger(count) && count > 0
      ? { kind: "referrer", eligibleInviteeCount: count }
      : { kind: "unrecognized" };
  }

  return { kind: "unrecognized" };
};

/**
 * Whether a referrer application takes exactly the referrer formula for the
 * count from its own subtotal.
 */
export const matchesReferrerFormula = (
  application: AppliedDiscount,
  eligibleInviteeCount: number
) => {
  const adjustment = application.discount.adjustment;
  const expectedAmount = calculateReferrerDiscountAmount({
    eligibleInviteeCount,
    remainingSubtotal: application.subtotalBefore,
  });
  return (
    adjustment.kind === "fixed" &&
    moneyEquals(adjustment.amount, application.amount) &&
    moneyEquals(expectedAmount, application.amount) &&
    isApplicationArithmeticConsistent(application)
  );
};

const offersInvitationRate = (adjustment: DiscountAdjustment) =>
  adjustment.kind === "percentage" &&
  adjustment.basisPoints === referralInvitationDiscountBasisPoints;

const takesExactInvitationRate = (application: AppliedDiscount) =>
  offersInvitationRate(application.discount.adjustment) &&
  isApplicationArithmeticConsistent(application) &&
  application.amount.value ===
    applyBasisPoints(
      application.subtotalBefore.value,
      referralInvitationDiscountBasisPoints
    );
