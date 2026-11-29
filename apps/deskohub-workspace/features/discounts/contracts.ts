import type { Discount } from "@deskohub/workspace-domain/features/discounts/contracts";
import {
  type CanonicalPromotionCode,
  discountQuoteCodec,
} from "@deskohub/workspace-domain/features/discounts/contracts";

export {
  appliedDiscountCodec,
  type CanonicalPromotionCode,
  canonicalPromotionCodeSchema,
  type DiscountId,
  discountBasisPointsSchema,
  discountCodec,
  discountIdSchema,
  discountQuoteCodec,
} from "@deskohub/workspace-domain/features/discounts/contracts";

import { Schema } from "effect";
import type { WorkspaceProductIdentity } from "@/features/checkout/product-identity";
import type { WorkspaceProductTarget } from "@/features/discounts/product-target";
import type { Locale } from "@/features/i18n";
import type { DotyposCustomerId } from "@/features/reservation/dotypos-customer";
import type { Money } from "@/shared/money/money";

export type ActiveSale = {
  readonly discount: Discount;
  readonly products: readonly WorkspaceProductTarget[];
};

export type ActiveSaleDiscoveryInput = {
  readonly locale: Locale;
};

export const discountAdvertisementQuoteCodec = discountQuoteCodec
  .pipe(Schema.brand("DiscountAdvertisementQuote"))
  .annotate({
    identifier: "DiscountAdvertisementQuote",
    description:
      "A discount quote produced only by anonymous advertisement discovery or affirmation.",
  });

export type DiscountAdvertisementQuote =
  typeof discountAdvertisementQuoteCodec.Type;

export const affirmedDiscountAdvertisementQuoteCodec =
  discountAdvertisementQuoteCodec
    .pipe(Schema.brand("AffirmedDiscountAdvertisementQuote"))
    .annotate({
      identifier: "AffirmedDiscountAdvertisementQuote",
      description:
        "An anonymous advertisement quote freshly affirmed at reservation submission.",
    });

export type AffirmedDiscountAdvertisementQuote =
  typeof affirmedDiscountAdvertisementQuoteCodec.Type;

export type DiscountAdvertisementInput = {
  readonly product: WorkspaceProductIdentity;
  readonly discountableSubtotal: Money;
  /**
   * Last date the reservation uses the workspace. Calendar sales apply only
   * when it is on or before the sale's last day.
   */
  readonly lastServiceDate: string;
  /**
   * Prague date the reservation starts. Discount-code service-date windows
   * are judged on it; later days of the reservation never count.
   */
  readonly firstServiceDate: string;
  /** Moment the booking is made; calendar sales are evaluated at it. */
  readonly bookedAt: Temporal.Instant;
  readonly locale: Locale;
};

export type DiscountQuoteInput = {
  readonly product: WorkspaceProductIdentity;
  readonly discountableSubtotal: Money;
  /**
   * Last date the reservation uses the workspace. Calendar sales apply only
   * when it is on or before the sale's last day.
   */
  readonly lastServiceDate: string;
  /**
   * Prague date the reservation starts. Discount-code service-date windows
   * are judged on it; later days of the reservation never count.
   */
  readonly firstServiceDate: string;
  /** Moment the booking is made; calendar sales are evaluated at it. */
  readonly bookedAt: Temporal.Instant;
  readonly locale: Locale;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly submittedCode?: CanonicalPromotionCode;
  /** Referral code the checkout carries for an unattributed customer. */
  readonly referralCode?: CanonicalPromotionCode;
};

export type {
  AppliedDiscount,
  Discount,
  DiscountAdjustment,
  DiscountQuote,
} from "@deskohub/workspace-domain/features/discounts/contracts";
