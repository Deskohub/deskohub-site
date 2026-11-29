import {
  type EntryPackInvoiceDocument,
  entryPackInvoiceDocumentSchema,
  type InvoiceDocument,
  invoiceDocumentSchema,
  isEntryPackInvoiceDocument,
  isManualInvoiceDocument,
  type ManualInvoiceDocument,
  manualInvoiceDocumentSchema,
} from "@deskohub/workspace-backend/features/accounting/invoice-document-schema";

export {
  decodeInvoiceDocument,
  type EntryPackInvoiceDocument,
  type InvoiceDocument,
  invoiceDocumentSchema,
  isEntryPackInvoiceDocument,
  isLineItemInvoiceDocument,
  isManualInvoiceDocument,
  type ManualInvoiceDocument,
  type ReservationInvoiceDocument,
} from "@deskohub/workspace-backend/features/accounting/invoice-document-schema";

import {
  getInvoiceVariableSymbol,
  type InvoiceNumber,
} from "@deskohub/workspace-domain/features/accounting/invoice";

export {
  formatInvoiceNumber,
  getInvoiceNumberingYear,
  getInvoiceVariableSymbol,
  type InvoiceNumber,
  invoiceNumberSchema,
} from "@deskohub/workspace-domain/features/accounting/invoice";

import { getInvoiceGenerationProvenance } from "@deskohub/workspace-backend/features/accounting/invoice-document";

export {
  makeInvoiceDocument,
  makeManualInvoiceDocument,
} from "@deskohub/workspace-backend/features/accounting/invoice-document";

import { Schema } from "effect";
import { m } from "@/features/i18n";
import { getPassTierName } from "@/features/passes/pass-offer.i18n";
import { withPassPurchaseCoffee } from "@/features/passes/pass-purchase-quote";
import { workspaceCurrencyCodeSchema } from "@/shared/money/currencies";
import { moneyToDecimalString, moneyWithValue } from "@/shared/money/money";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";
import {
  instantStringSchema,
  plainDateStringSchema,
  temporalInstantToIsoString,
  temporalInstantToPlainDate,
} from "@/shared/utils/temporal";
import {
  type AccountingDocumentSnapshot,
  type PassPurchaseAccountingSnapshot,
  workspaceAccountingSupplier,
} from "./accounting-document-snapshot";
import type { InvoiceBuyer } from "./billing-identity";
import {
  type InvoiceVariableSymbol,
  invoiceVariableSymbolSchema,
  type NormalizedManualInvoiceInput,
} from "./manual-invoice";

export {
  type InvoiceBuyer,
  invoiceBuyerSchema,
} from "./billing-identity";

export const getInvoiceEmailReference = (document: InvoiceDocument) => {
  if (isManualInvoiceDocument(document)) return { source: "manual" } as const;
  if (isEntryPackInvoiceDocument(document)) {
    return { source: "pass-purchase", orderId: document.orderId } as const;
  }
  return {
    source: "reservation",
    orderId: document.workspaceReservationId,
  } as const;
};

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
