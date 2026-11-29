import type { passPurchaseQuoteCodec } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";

import { unlimitedPassCoffeePrice } from "./pass-offer";

export { passPurchaseQuoteCodec } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";

export type PassPurchaseQuote = typeof passPurchaseQuoteCodec.Type;

export { withPassPurchaseCoffee } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";

export const catalogCoffeeAmountMinor = (unlimitedCoffee?: boolean | null) =>
  unlimitedCoffee ? unlimitedPassCoffeePrice.value : null;
