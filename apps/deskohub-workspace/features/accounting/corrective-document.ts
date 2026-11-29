import {
  type CorrectiveDocumentNumber,
  correctiveDocumentNumberSchema,
} from "@deskohub/workspace-domain/features/accounting/corrective-document";

export {
  type CorrectiveDocumentNumber,
  correctiveDocumentNumberSchema,
} from "@deskohub/workspace-domain/features/accounting/corrective-document";

import { BigDecimal, Schema } from "effect";

export {
  type CorrectiveDocument,
  decodeCorrectiveDocument,
} from "@deskohub/workspace-backend/features/accounting/corrective-document-schema";

import type { CorrectiveDocument } from "@deskohub/workspace-backend/features/accounting/corrective-document-schema";
import type { InvoiceDocument } from "@/features/accounting/invoice";
import type { InvoiceCancellationCause } from "@/features/accounting/invoice-cancellation";
import { getInvoiceStatedLines } from "@/features/accounting/invoice-presentation";
import {
  getInvoiceSettlement,
  getInvoiceTotal,
} from "@/features/accounting/invoice-settlement";
import type { InvoiceId } from "@/features/accounting/manual-invoice";
import type { AdministrationActor } from "@/features/administrators/administration-source";
import {
  instantStringSchema,
  temporalInstantToIsoString,
} from "@/shared/utils/temporal";

const decodeCorrectiveDocumentNumber = Schema.decodeUnknownSync(
  correctiveDocumentNumberSchema
);

export const formatCorrectiveDocumentNumber = (input: {
  readonly year: number;
  readonly sequence: number;
}): CorrectiveDocumentNumber => {
  if (
    !Number.isInteger(input.year) ||
    !Number.isInteger(input.sequence) ||
    input.sequence < 1
  ) {
    throw new RangeError(
      "Corrective document number components are outside their range."
    );
  }

  return decodeCorrectiveDocumentNumber(
    `WS-OD-${input.year}-${input.sequence.toString().padStart(6, "0")}`
  );
};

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
  };
  readonly cause: InvoiceCancellationCause;
  readonly actor: AdministrationActor;
  readonly documentNumber: CorrectiveDocumentNumber;
  readonly issuedAt: Temporal.Instant;
}): CorrectiveDocument => {
  const { document } = input.invoice;
  const total = getInvoiceTotal(document);
  const issuedAt = instantStringSchema.make(
    temporalInstantToIsoString(input.issuedAt)
  );
  const refunded =
    getInvoiceSettlement(document)._tag === "Paid" &&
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
