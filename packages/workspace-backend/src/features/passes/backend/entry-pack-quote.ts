import { createHash } from "node:crypto";
import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  type EntryPackProduct,
  getEntryPackPrice,
  getEntryPackValidity,
} from "@deskohub/workspace-domain/features/passes/pass-offer";
import {
  catalogCoffeeAmountMinor,
  type PassPurchaseQuote,
} from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
import { Effect } from "effect";
import type { CanonicalPromotionCode } from "../../discounts/contracts";
import { DiscountService } from "../../discounts/discount.service";

/** The terms of a price the buyer has seen, independent of labels and timers. */
export const getPassPurchasePriceFingerprint = (
  quote: PassPurchaseQuote,
  coffeeAmountMinor = catalogCoffeeAmountMinor(quote.unlimitedCoffee)
) =>
  createHash("sha256")
    .update(
      JSON.stringify([
        quote.discountableSubtotal,
        quote.discountedSubtotal,
        quote.discounts.map(({ discount, amount }) => [discount.id, amount]),
        quote.selection?.submittedCode,
        quote.selection?.referralCode,
        ...(coffeeAmountMinor === null ? [] : [coffeeAmountMinor]),
      ])
    )
    .digest("hex");

export const quoteEntryPack = Effect.fn("quoteEntryPack")(function* (input: {
  readonly product: EntryPackProduct;
  readonly buyer: DotyposCustomerId;
  readonly purchasedAt: Temporal.Instant;
  readonly locale: Locale;
  readonly submittedCode?: CanonicalPromotionCode;
  readonly referralCode?: CanonicalPromotionCode;
}) {
  const { validFrom, validUntil } = getEntryPackValidity(
    input.purchasedAt,
    input.product.size
  );
  const discounts = yield* DiscountService;
  const discountInput = {
    product: input.product,
    discountableSubtotal: getEntryPackPrice(input.product),
    firstServiceDate: validFrom,
    lastServiceDate: validFrom,
    bookedAt: input.purchasedAt,
    locale: input.locale,
    dotyposCustomerId: input.buyer,
    ...(input.referralCode !== undefined && {
      referralCode: input.referralCode,
    }),
  };
  const quote = yield* discounts.quote({
    ...discountInput,
    ...(input.submittedCode !== undefined && {
      submittedCode: input.submittedCode,
    }),
  });
  return { quote, discountInput, validFrom, validUntil };
});
