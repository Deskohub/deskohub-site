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
  invoiceSupplierSchema,
  isEntryPackInvoiceDocument,
  isLineItemInvoiceDocument,
  isManualInvoiceDocument,
  type ManualInvoiceDocument,
  type ReservationInvoiceDocument,
  storedInvoiceBuyerSchema,
} from "@deskohub/workspace-backend/features/accounting/invoice-document-schema";

import {
  type InvoiceNumber,
  invoiceNumberSchema,
} from "@deskohub/workspace-domain/features/accounting/invoice";

export {
  type InvoiceNumber,
  invoiceNumberSchema,
} from "@deskohub/workspace-domain/features/accounting/invoice";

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

const decodeInvoiceNumber = Schema.decodeUnknownSync(invoiceNumberSchema);
export const getInvoiceNumberingYear = (issuedAt: Temporal.Instant) =>
  issuedAt.toZonedDateTimeISO(workspaceSiteConstants.location.timeZone).year;

export const formatInvoiceNumber = (input: {
  readonly year: number;
  readonly sequence: number;
}): InvoiceNumber => {
  if (
    !Number.isInteger(input.year) ||
    !Number.isInteger(input.sequence) ||
    input.sequence < 1
  ) {
    throw new RangeError("Invoice number components are outside their range.");
  }

  return decodeInvoiceNumber(
    `WS-FV-${input.year}-${input.sequence.toString().padStart(6, "0")}`
  );
};

export const makeInvoiceDocument = (input: {
  readonly source: AccountingDocumentSnapshot;
  readonly buyer: InvoiceBuyer;
  readonly paymentAttemptId: string;
  readonly invoiceNumber: InvoiceNumber;
  readonly issuedAt: Temporal.Instant;
  readonly fulfilledAt: Temporal.Instant;
  readonly paidAt: Temporal.Instant;
  readonly provenance?: {
    readonly source: "reservation-request" | "post-order-link";
  };
}): InvoiceDocument => {
  const generatedAt = instantStringSchema.make(
    temporalInstantToIsoString(input.issuedAt)
  );
  return invoiceDocumentSchema.make({
    ...input.source,
    supplier: {
      ...input.source.supplier,
      commercialRegister: workspaceSiteConstants.company.commercialRegister,
    },
    buyer: input.buyer,
    paymentAttemptId: input.paymentAttemptId,
    invoiceNumber: input.invoiceNumber,
    issuedAt: generatedAt,
    fulfilledAt: instantStringSchema.make(
      temporalInstantToIsoString(input.fulfilledAt)
    ),
    paidAt: instantStringSchema.make(temporalInstantToIsoString(input.paidAt)),
    provenance: {
      ...getInvoiceGenerationProvenance(generatedAt),
      ...(input.provenance ?? { source: "reservation-request" }),
    },
  });
};

export const getInvoiceVariableSymbol = (
  invoiceNumber: InvoiceNumber
): InvoiceVariableSymbol =>
  invoiceVariableSymbolSchema.make(invoiceNumber.replace(/\D/g, "").slice(-10));

export const makeManualInvoiceDocument = (input: {
  readonly normalized: NormalizedManualInvoiceInput;
  readonly invoiceNumber: InvoiceNumber;
  readonly issuedAt: Temporal.Instant;
}): ManualInvoiceDocument => {
  const { normalized } = input;
  const generatedAt = instantStringSchema.make(
    temporalInstantToIsoString(input.issuedAt)
  );
  return manualInvoiceDocumentSchema.make({
    documentKind: "manual",
    invoiceId: normalized.invoiceId,
    dotyposCustomerId: normalized.dotyposCustomerId,
    locale: normalized.locale,
    supplier: {
      ...workspaceAccountingSupplier,
      commercialRegister: workspaceSiteConstants.company.commercialRegister,
    },
    buyer: normalized.buyer,
    delivery: { email: normalized.deliveryEmail },
    invoiceNumber: input.invoiceNumber,
    issuedAt: generatedAt,
    serviceDate: normalized.serviceDate,
    ...(normalized.payment.status === "paid"
      ? { payment: normalized.payment }
      : { dueDate: normalized.payment.date }),
    currency: normalized.currency,
    variableSymbol:
      normalized.variableSymbol ??
      getInvoiceVariableSymbol(input.invoiceNumber),
    lines: normalized.lines,
    total: normalized.total,
    provenance: {
      ...normalized.provenance,
      ...getInvoiceGenerationProvenance(generatedAt),
    },
  });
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

const getInvoiceGenerationProvenance = (
  generatedAt: typeof instantStringSchema.Type
) => ({ system: "deskohub-workspace" as const, generatedAt });
