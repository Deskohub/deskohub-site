import {
  type InvoiceBuyer,
  makeBillingIdentitySchemas,
} from "@deskohub/workspace-domain/features/accounting/billing-identity-schema";
import {
  getInvoiceVariableSymbol,
  type InvoiceNumber,
} from "@deskohub/workspace-domain/features/accounting/invoice";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  instantStringSchema,
  temporalInstantToIsoString,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import type { AccountingDocumentSnapshot } from "./accounting-document-snapshot-schema";
import {
  type InvoiceDocument,
  invoiceDocumentSchema,
  type ManualInvoiceDocument,
  manualInvoiceDocumentSchema,
} from "./invoice-document-schema";
import type { NormalizedManualInvoiceInput } from "./manual-invoice";
import { workspaceAccountingSupplier } from "./reservation-accounting-snapshot";

/**
 * The invoice buyer as accounting stores it. Decoding reports one generic
 * error, so it uses the unlocalized validation messages.
 */
export const { invoiceBuyerSchema } = makeBillingIdentitySchemas();

/** The provenance every generated accounting document records. */
export const getInvoiceGenerationProvenance = (
  generatedAt: typeof instantStringSchema.Type
) => ({ system: "deskohub-workspace" as const, generatedAt });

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
