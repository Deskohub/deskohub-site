import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { correctiveDocuments } from "../../db/schema";
import {
  type CorrectiveDocument,
  correctiveDocumentSchema,
} from "./corrective-document-schema";
import { sealedAccountingJson } from "./sealed-accounting-json";

/** Corrective documents, sealed beside their numbering. */
export const sealedCorrectiveDocuments = sealedAccountingJson({
  label: "Corrective document",
  table: correctiveDocuments,
  keyId: correctiveDocuments.keyId,
  ciphertext: correctiveDocuments.encryptedDocument,
  plaintext: { cancelledInvoiceId: correctiveDocuments.cancelledInvoiceId },
  encode: (document: CorrectiveDocument) => document,
  schema: correctiveDocumentSchema,
});

/** The corrective document reads that only open documents. */
export const makeCorrectiveDocumentReads = Effect.map(
  sealedCorrectiveDocuments,
  (sealed) => ({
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
  })
);
