import type { CorrectiveDocumentNumber } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type { InvoiceCancellationCause } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import type { RecordedInvoicePayment } from "@deskohub/workspace-domain/features/accounting/invoice-payment";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import type { AdministrationActor } from "@deskohub/workspace-domain/features/administrators/administration-source";
import {
  instantStringSchema,
  temporalInstantToIsoString,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { BigDecimal } from "effect";
import type { CorrectiveDocument } from "./corrective-document-schema";
import type { InvoiceDocument } from "./invoice-document-schema";
import { getInvoiceStatedLines } from "./invoice-presentation";
import { getInvoiceSettlement, getInvoiceTotal } from "./invoice-settlement";

const negateDecimal = (amount: string) =>
  BigDecimal.format(BigDecimal.negate(BigDecimal.fromStringUnsafe(amount)));

/**
 * Builds the corrective document that cancels the issued invoice, issued at
 * the cancellation instant under its allocated number.
 */
export const makeCorrectiveDocument = (input: {
  readonly invoice: {
    readonly id: InvoiceId;
    readonly document: InvoiceDocument;
    readonly recordedPayment: RecordedInvoicePayment | null;
  };
  readonly cause: InvoiceCancellationCause;
  readonly actor: AdministrationActor;
  readonly documentNumber: CorrectiveDocumentNumber;
  readonly issuedAt: Temporal.Instant;
}): CorrectiveDocument => {
  const { document, recordedPayment } = input.invoice;
  const total = getInvoiceTotal(document);
  const issuedAt = instantStringSchema.make(
    temporalInstantToIsoString(input.issuedAt)
  );
  const refunded =
    getInvoiceSettlement(document, recordedPayment)._tag === "Paid" &&
    BigDecimal.isPositive(BigDecimal.fromStringUnsafe(total.amount));

  return {
    documentKind: "invoice-cancellation",
    documentNumber: input.documentNumber,
    issuedAt,
    locale: document.locale,
    dotyposCustomerId: document.dotyposCustomerId,
    cause: input.cause,
    correctedInvoice: {
      invoiceId: input.invoice.id,
      invoiceNumber: document.invoiceNumber,
      issuedAt: document.issuedAt,
    },
    supplier: document.supplier,
    buyer: document.buyer,
    currency: total.currency,
    lines: getInvoiceStatedLines(document).map((line) => ({
      description: line.description,
      amount: negateDecimal(line.amount),
    })),
    total: negateDecimal(total.amount),
    settlement: refunded ? "refund_due" : "nothing_due",
    provenance: {
      source: input.actor.source,
      actor: input.actor.administrator.email,
      system: "deskohub-workspace",
      generatedAt: issuedAt,
    },
  };
};
