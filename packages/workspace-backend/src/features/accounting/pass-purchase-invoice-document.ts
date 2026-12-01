import * as m from "@deskohub/i18n/paraglide/messages";
import type { InvoiceBuyer } from "@deskohub/workspace-domain/features/accounting/billing-identity-schema";
import {
  getInvoiceVariableSymbol,
  type InvoiceNumber,
} from "@deskohub/workspace-domain/features/accounting/invoice";
import { getPassTierName } from "@deskohub/workspace-domain/features/passes/pass-offer.i18n";
import { withPassPurchaseCoffee } from "@deskohub/workspace-domain/features/passes/pass-purchase-quote";
import { workspaceCurrencyCodeSchema } from "@deskohub/workspace-domain/shared/money/currencies";
import {
  moneyToDecimalString,
  moneyWithValue,
} from "@deskohub/workspace-domain/shared/money/money";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  instantStringSchema,
  plainDateStringSchema,
  temporalInstantToIsoString,
  temporalInstantToPlainDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Schema } from "effect";
import type { PassPurchaseAccountingSnapshot } from "./accounting-document-snapshot-schema";
import { getInvoiceGenerationProvenance } from "./invoice-document";
import {
  type EntryPackInvoiceDocument,
  entryPackInvoiceDocumentSchema,
} from "./invoice-document-schema";

/** A pass-purchase invoice with its lines worded in the purchase's locale. */
export const makePassPurchaseInvoiceDocument = (input: {
  readonly source: PassPurchaseAccountingSnapshot;
  readonly buyer: InvoiceBuyer;
  readonly paymentAttemptId: string;
  readonly invoiceNumber: InvoiceNumber;
  readonly issuedAt: Temporal.Instant;
  readonly paidAt: Temporal.Instant;
}): EntryPackInvoiceDocument => {
  const { source, invoiceNumber } = input;
  const { locale, quote, product, coffeeAmountMinor } = source;
  const issuedAt = instantStringSchema.make(
    temporalInstantToIsoString(input.issuedAt)
  );
  const description = [
    product.kind === "entry-pack"
      ? m.passEntryPack({}, { locale })
      : m.passUnlimited({}, { locale }),
    getPassTierName(product.tier, locale),
    ...(product.kind === "entry-pack"
      ? [m.passEntryCount({ count: product.size }, { locale })]
      : []),
  ].join(" · ");
  return entryPackInvoiceDocumentSchema.make({
    documentKind: "pass-purchase",
    orderId: source.orderId,
    dotyposCustomerId: source.dotyposCustomerId,
    locale,
    supplier: {
      ...source.supplier,
      commercialRegister: workspaceSiteConstants.company.commercialRegister,
    },
    buyer: input.buyer,
    delivery: source.delivery,
    paymentAttemptId: input.paymentAttemptId,
    invoiceNumber,
    issuedAt,
    serviceDate: source.serviceDate,
    payment: {
      status: "paid",
      date: plainDateStringSchema.make(
        temporalInstantToPlainDate({
          instant: input.paidAt,
          timeZone: workspaceSiteConstants.location.timeZone,
        }).toString()
      ),
    },
    currency: Schema.decodeUnknownSync(workspaceCurrencyCodeSchema)(
      quote.discountedSubtotal.currency
    ),
    variableSymbol: getInvoiceVariableSymbol(invoiceNumber),
    lines: [
      { description, price: moneyToDecimalString(quote.discountableSubtotal) },
      ...quote.discounts.map(({ amount, discount }) => ({
        description: discount.label,
        price: moneyToDecimalString({ ...amount, value: -amount.value }),
      })),
      ...(coffeeAmountMinor !== undefined
        ? [
            {
              description: m.checkoutSummaryItemCoffee({}, { locale }),
              price: moneyToDecimalString(
                moneyWithValue(coffeeAmountMinor, quote.discountedSubtotal)
              ),
            },
          ]
        : []),
    ],
    total: moneyToDecimalString(
      withPassPurchaseCoffee(quote.discountedSubtotal, coffeeAmountMinor)
    ),
    provenance: getInvoiceGenerationProvenance(issuedAt),
  });
};
