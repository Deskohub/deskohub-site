import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { WorkspaceProductIdentity } from "@deskohub/workspace-domain/features/checkout/product-identity";
import type { Discount } from "@deskohub/workspace-domain/features/discounts/contracts";
import type {
  DiscountCodeId,
  PromotionCodeId,
  StoredDiscountId,
  VoucherId,
} from "@deskohub/workspace-domain/features/discounts/persistence-contracts";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";

export type DiscountProvenance = {
  readonly providerNamespace: string;
  readonly providerReference: string;
  readonly details?:
    | {
        readonly calendarId: string;
        readonly eventReference: string;
        readonly occurrenceDate: string;
        readonly storedDiscountId: StoredDiscountId;
      }
    | {
        readonly discountCodeId: DiscountCodeId;
        readonly storedDiscountId: StoredDiscountId;
      }
    | {
        readonly voucherId: VoucherId;
      }
    | {
        readonly discountGroupId: string;
        readonly dotyposCustomerId: DotyposCustomerId;
      }
    | {
        readonly referralInvitation: {
          readonly invitedDotyposCustomerId: DotyposCustomerId;
          readonly referrerDotyposCustomerId: DotyposCustomerId;
          readonly promotionCodeId: PromotionCodeId;
        };
      }
    | {
        readonly referralReferrer: {
          readonly referrerDotyposCustomerId: DotyposCustomerId;
          readonly eligibleInviteeCount: number;
          readonly discountPercentage: string;
        };
      };
};

export type DiscountClaimInstruction =
  | {
      readonly kind: "discount_code";
      readonly codeId: DiscountCodeId;
      readonly storedDiscountId: StoredDiscountId;
      readonly dotyposCustomerId: DotyposCustomerId;
      readonly product: WorkspaceProductIdentity;
    }
  | {
      readonly kind: "voucher";
      readonly voucherId: VoucherId;
      readonly availableAmount: Money;
      readonly dotyposCustomerId: DotyposCustomerId;
    }
  | {
      readonly kind: "referral_invitation";
      readonly invitedDotyposCustomerId: DotyposCustomerId;
      readonly referrerDotyposCustomerId: DotyposCustomerId;
      readonly promotionCodeId: PromotionCodeId;
    };

export type DiscountCandidate = {
  readonly discount: Discount;
  readonly provenance: DiscountProvenance;
  readonly claim?: DiscountClaimInstruction;
};

/**
 * The candidates a provider resolved, and whether it resolved every discount
 * it owns. Only a complete resolution shows that a missing discount is gone.
 */
export type DiscountCandidateResolution = {
  readonly candidates: readonly DiscountCandidate[];
  readonly complete: boolean;
};
