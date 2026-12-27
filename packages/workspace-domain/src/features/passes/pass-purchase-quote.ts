import { Schema } from "effect";
import { type Money, moneyWithValue } from "../../shared/money/money";
import {
  canonicalPromotionCodeSchema,
  discountIdSchema,
  discountQuoteCodec,
} from "../discounts/contracts";
import { unlimitedPassCoffeePrice } from "./pass-offer";

export const passQuoteSelectionSchema = Schema.Struct({
  submittedCode: Schema.optionalKey(canonicalPromotionCodeSchema),
  referralCode: Schema.optionalKey(canonicalPromotionCodeSchema),
});

/**
 * A code taken over from the order this one replaced that its price doesn't
 * include: it couldn't be checked, or it isn't available for this order.
 */
export const unappliedDiscountCodeSchema = Schema.Struct({
  code: canonicalPromotionCodeSchema,
  reason: Schema.Literals(["not-checked", "unavailable"]),
});

export type UnappliedDiscountCode = typeof unappliedDiscountCodeSchema.Type;

/** The buyer's private pricing inputs and the applied code's discount ID. */
export const passPurchaseQuoteCodec = Schema.Struct({
  ...discountQuoteCodec.fields,
  selection: Schema.optionalKey(passQuoteSelectionSchema),
  submittedCodeDiscountId: Schema.optionalKey(discountIdSchema),
  unappliedDiscountCode: Schema.optionalKey(unappliedDiscountCodeSchema),
  unlimitedCoffee: Schema.optionalKey(Schema.Literal(true)),
});

/** Coffee is priced in the same currency and minor units as the pass. */
export const withPassPurchaseCoffee = (
  base: Money,
  coffeeAmountMinor?: number | null
) => moneyWithValue(base.value + (coffeeAmountMinor ?? 0), base);

export type PassPurchaseQuote = typeof passPurchaseQuoteCodec.Type;

/** The coffee add-on the catalog charges, or none when it was not chosen. */
export const catalogCoffeeAmountMinor = (unlimitedCoffee?: boolean | null) =>
  unlimitedCoffee ? unlimitedPassCoffeePrice.value : null;
