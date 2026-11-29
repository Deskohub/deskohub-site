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
