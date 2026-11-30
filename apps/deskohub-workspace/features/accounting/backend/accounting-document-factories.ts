import {
  CorrectiveDocuments,
  PassPurchaseInvoiceDocuments,
} from "@deskohub/workspace-backend/features/accounting/accounting-document-factories";
import { Layer } from "effect";
import { makeCorrectiveDocument } from "@/features/accounting/corrective-document";
import { makePassPurchaseInvoiceDocument } from "@/features/accounting/pass-purchase-invoice-document";

/** Pass-purchase invoices with their lines worded from the app's messages. */
export const PassPurchaseInvoiceDocumentsLive = Layer.succeed(
  PassPurchaseInvoiceDocuments,
  { make: makePassPurchaseInvoiceDocument }
);

/** Corrective documents restating the invoice lines the app presents. */
export const CorrectiveDocumentsLive = Layer.succeed(CorrectiveDocuments, {
  make: makeCorrectiveDocument,
});
