import type { passPurchaseQuoteCodec } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";

export { passPurchaseQuoteCodec } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";

export type PassPurchaseQuote = typeof passPurchaseQuoteCodec.Type;

export { withPassPurchaseCoffee } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
