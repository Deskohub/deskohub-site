import type {
  CanonicalPromotionCode,
  Discount,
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

import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { WorkspaceProductIdentity } from "@deskohub/workspace-domain/features/checkout/product-identity";
import type { WorkspaceProductTarget } from "@deskohub/workspace-domain/features/discounts/product-target";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";

export type ActiveSale = {
  readonly discount: Discount;
  readonly products: readonly WorkspaceProductTarget[];
};

export type ActiveSaleDiscoveryInput = {
  readonly locale: Locale;
};

export {
  type AffirmedDiscountAdvertisementQuote,
  affirmedDiscountAdvertisementQuoteCodec,
  type DiscountAdvertisementQuote,
  discountAdvertisementQuoteCodec,
} from "@deskohub/workspace-domain/features/discounts/contracts";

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
