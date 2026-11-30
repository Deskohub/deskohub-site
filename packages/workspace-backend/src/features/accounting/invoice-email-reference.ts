import {
  type InvoiceDocument,
  isEntryPackInvoiceDocument,
  isManualInvoiceDocument,
} from "./invoice-document-schema";

/** What an invoice email names as the document's origin. */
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
