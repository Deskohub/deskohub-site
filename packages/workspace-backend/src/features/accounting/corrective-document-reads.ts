import type { CorrectiveDocumentId } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { correctiveDocuments, invoicePartialCredits } from "../../db/schema";
import {
  type CorrectiveDocument,
  correctiveDocumentSchema,
} from "./corrective-document-schema";
import { sealedAccountingJson } from "./sealed-accounting-json";

/** Full-cancellation corrective documents, sealed beside their numbering. */
export const sealedCorrectiveDocuments = sealedAccountingJson({
  label: "Corrective document",
  table: correctiveDocuments,
  keyId: correctiveDocuments.keyId,
  ciphertext: correctiveDocuments.encryptedDocument,
  plaintext: { cancelledInvoiceId: correctiveDocuments.cancelledInvoiceId },
  encode: (document: CorrectiveDocument) => document,
  schema: correctiveDocumentSchema,
});

/** Partial credit note documents, sealed beside their numbering and amount. */
export const sealedPartialCreditDocuments = sealedAccountingJson({
  label: "Partial credit note",
  table: invoicePartialCredits,
  keyId: invoicePartialCredits.keyId,
  ciphertext: invoicePartialCredits.encryptedDocument,
  plaintext: {
    id: invoicePartialCredits.id,
    invoiceId: invoicePartialCredits.invoiceId,
  },
  encode: (document: CorrectiveDocument) => document,
  schema: correctiveDocumentSchema,
});

/** The corrective document reads that only open documents. */
export const makeCorrectiveDocumentReads = Effect.gen(function* () {
  const sealed = yield* sealedCorrectiveDocuments;
  const sealedPartial = yield* sealedPartialCreditDocuments;
  return {
    /**
     * Decrypts the corrective document that cancelled the invoice; null for
     * an invoice no corrective document cancelled.
     */
    findForInvoice: (invoiceId: InvoiceId) =>
      sealed
        .open({
          reference: { type: "invoiceId", id: invoiceId },
          where: eq(correctiveDocuments.cancelledInvoiceId, invoiceId),
        })
        .pipe(Effect.map((opened) => opened?.value ?? null)),
    /**
     * Decrypts one partial credit note by id; null when absent.
     */
    findPartialCredit: (partialCreditId: CorrectiveDocumentId) =>
      sealedPartial
        .open({
          reference: { type: "correctiveDocumentId", id: partialCreditId },
          where: eq(invoicePartialCredits.id, partialCreditId),
        })
        .pipe(Effect.map((opened) => opened?.value ?? null)),
  };
});
