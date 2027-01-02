import type { RecordedInvoicePayment } from "@deskohub/workspace-domain/features/accounting/invoice-payment";
import { Data, Effect } from "effect";
import type { InvoiceDocument } from "../invoice-document-schema";
import type { InvoicePartialCreditAdjustment } from "../invoice-settlement";

/**
 * The PDF renderer initializes its fonts when it loads, so it loads with the
 * first render, never at import, and a host bundle without its font files
 * still starts.
 */
const loadInvoicePdfDocument = Effect.promise(
  () => import("./invoice-pdf-document")
);

export class InvoicePdfRenderingError extends Data.TaggedError(
  "InvoicePdfRenderingError"
)<{
  readonly message: string;
}> {}

/** An issued invoice's PDF as a file to download, named by its number. */
export interface InvoicePdfFile {
  readonly bytes: Uint8Array;
  /** `<invoice number>.pdf`; invoice numbers are ASCII letters, digits and hyphens. */
  readonly fileName: string;
}

export const renderInvoicePdfFile = (
  document: InvoiceDocument,
  recordedPayment: RecordedInvoicePayment | null,
  partialCredits: readonly InvoicePartialCreditAdjustment[] = []
): Effect.Effect<InvoicePdfFile, InvoicePdfRenderingError> =>
  renderInvoicePdf(document, recordedPayment, partialCredits).pipe(
    Effect.map(
      (bytes): InvoicePdfFile => ({
        bytes,
        fileName: `${document.invoiceNumber}.pdf`,
      })
    )
  );

export const renderInvoicePdf = (
  document: InvoiceDocument,
  recordedPayment: RecordedInvoicePayment | null,
  partialCredits: readonly InvoicePartialCreditAdjustment[] = []
): Effect.Effect<Buffer, InvoicePdfRenderingError> =>
  Effect.flatMap(loadInvoicePdfDocument, ({ renderInvoicePdfDocument }) =>
    renderInvoicePdfDocument(document, recordedPayment, partialCredits)
  );
