import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import {
  type PassPurchaseQuote,
  passPurchaseQuoteCodec,
} from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
import { Effect, Schema } from "effect";
import type { CanonicalPromotionCode } from "../../discounts/contracts";
import {
  type ApplyDiscountCodeInput,
  DiscountService,
} from "../../discounts/discount.service";
import {
  canCustomerContinuePassPurchase,
  findOwnedPassPurchaseOrder,
} from "./entry-pack-order";

/** Prices a pass with a code, as its quote stores the result. */
export const quoteWithDiscountCode = Effect.fn("quoteWithDiscountCode")(
  function* (input: ApplyDiscountCodeInput) {
    const discounts = yield* DiscountService;
    const { application, quote } = yield* discounts.applyDiscountCode(input);
    const submittedCodeDiscountId = application.discount.id;
    return {
      ...quote,
      ...(quote.discounts.some(
        ({ discount }) => discount.id === submittedCodeDiscountId
      ) && { submittedCodeDiscountId }),
    };
  }
);

/**
 * The code of the order a new one replaces, whether its price included it or
 * not. `orderIds` runs from the latest order back: one that was never
 * recorded, or that another buyer owns, is passed over, and the first
 * recorded one decides, so a code the buyer removed stays removed.
 */
export const readReplacedOrderDiscountCode = Effect.fn(
  "readReplacedOrderDiscountCode"
)(function* (input: {
  readonly buyerAccountId: CustomerAccountId;
  readonly product: "entry-pack" | "unlimited";
  readonly orderIds: readonly OrderId[];
}) {
  for (const orderId of new Set(input.orderIds)) {
    const replaced = yield* findOwnedPassPurchaseOrder(
      orderId,
      input.buyerAccountId,
      input.product
    );
    if (!replaced || !canCustomerContinuePassPurchase(replaced.purchase))
      continue;
    const quote = yield* Schema.decodeUnknownEffect(passPurchaseQuoteCodec)(
      replaced.purchase.quote
    );
    return quote.unappliedDiscountCode?.code ?? quote.selection?.submittedCode;
  }
  return undefined;
});

/**
 * Adds the replaced order's code to a new order's price as if the buyer had
 * typed it. A code that can't be applied never stops the purchase: the quote
 * keeps it with the reason, for Pay to show.
 */
export const carryDiscountCode = (
  code: CanonicalPromotionCode | undefined,
  input: Omit<ApplyDiscountCodeInput, "submittedCode">
): Effect.Effect<
  Pick<
    PassPurchaseQuote,
    "selection" | "submittedCodeDiscountId" | "unappliedDiscountCode"
  > &
    typeof input.baseQuote,
  never,
  DiscountService
> => {
  const { referralCode, baseQuote } = input;
  const referral = referralCode !== undefined && { referralCode };
  if (code === undefined)
    return Effect.succeed({ ...baseQuote, selection: { ...referral } });
  const unapplied = (reason: "not-checked" | "unavailable") => ({
    ...baseQuote,
    selection: { ...referral },
    unappliedDiscountCode: { code, reason },
  });
  return quoteWithDiscountCode({ ...input, submittedCode: code }).pipe(
    Effect.map((quote) => ({
      ...quote,
      selection: { submittedCode: code, ...referral },
    })),
    Effect.catchTag("PromotionCodeUnavailableError", () =>
      Effect.succeed(unapplied("unavailable"))
    ),
    Effect.catch((error) =>
      Effect.logWarning("The replaced order's discount code wasn't checked", {
        error,
      }).pipe(Effect.as(unapplied("not-checked")))
    )
  );
};
