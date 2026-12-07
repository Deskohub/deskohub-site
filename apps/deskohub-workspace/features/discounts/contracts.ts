export type {
  ActiveSale,
  DiscountAdvertisementInput,
  DiscountQuoteInput,
} from "@deskohub/workspace-backend/features/discounts/contracts";
export type {
  AppliedDiscount,
  Discount,
  DiscountAdjustment,
  DiscountQuote,
} from "@deskohub/workspace-domain/features/discounts/contracts";
export {
  type AffirmedDiscountAdvertisementQuote,
  affirmedDiscountAdvertisementQuoteCodec,
  appliedDiscountCodec,
  type CanonicalPromotionCode,
  canonicalPromotionCodeSchema,
  type DiscountAdvertisementQuote,
  type DiscountId,
  discountAdvertisementQuoteCodec,
  discountIdSchema,
  discountQuoteCodec,
} from "@deskohub/workspace-domain/features/discounts/contracts";
