import type { DotyposCustomerId } from "@deskohub/dotypos";
import type { AccountDataExportDocumentKindName } from "@deskohub/workspace-domain/features/account/account-data-export-sections";
import type { CorrectiveDocumentId } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { Data, Effect } from "effect";
import { ReadLimitExceededError } from "../../../shared/backend/read-limit";
import { renderCorrectiveDocumentPdfFile } from "../../accounting/backend/corrective-document-pdf";
import { renderInvoicePdfFile } from "../../accounting/backend/invoice-pdf";
import type { CorrectiveDocument } from "../../accounting/corrective-document-schema";
import type { Invoice } from "../../accounting/invoice-record";

/**
 * One PDF document of the account data export: an invoice issued to the
 * customer, or a credit note that cancelled or partially credited one,
 * rendered on demand from its sealed document and named after its number.
 */
export type AccountExportDocument = {
  readonly kind: AccountDataExportDocumentKindName;
  /** `<document number>.pdf`; numbers are ASCII letters, digits and hyphens. */
  readonly fileName: string;
  readonly bytes: Uint8Array;
};

/** A cancelled or partially credited invoice whose credit note couldn't be found. */
class MissingCorrectiveDocumentError extends Data.TaggedError(
  "MissingCorrectiveDocumentError"
) {}

/**
 * The reads behind the export's PDF documents, owned by the accounting
 * records wherever they run.
 */
export type AccountExportInvoiceDocumentReads = {
  /**
   * The customer's issued invoices, oldest first, decrypted. More than
   * `limit` fails with `ReadLimitExceededError` before decrypting any.
   */
  readonly listInvoices: (input: {
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly limit: number;
  }) => Effect.Effect<readonly Invoice[], unknown>;
  /** The decrypted credit note that cancelled the invoice; null when none. */
  readonly loadCorrectiveDocument: (
    invoiceId: InvoiceId
  ) => Effect.Effect<CorrectiveDocument | null, unknown>;
  /** One decrypted partial credit note; null when absent. */
  readonly loadPartialCreditDocument?: (
    creditNoteId: CorrectiveDocumentId
  ) => Effect.Effect<CorrectiveDocument | null, unknown>;
};

/**
 * The PDF documents of the customer's invoices: every invoice's PDF, then
 * every partial credit note and full-cancellation credit note, each in issue
 * order. Rendering stops with `ReadLimitExceededError` as soon as the
 * documents hold more than `maxBytes`.
 */
export const listAccountExportInvoiceDocuments =
  (reads: AccountExportInvoiceDocumentReads) =>
  (input: {
    readonly dotyposCustomerId: DotyposCustomerId;
    readonly limit: number;
    readonly maxBytes: number;
  }): Effect.Effect<readonly AccountExportDocument[], unknown> =>
    Effect.gen(function* () {
      const issued = yield* reads.listInvoices(input);
      let renderedBytes = 0;
      const withinBudget = (document: AccountExportDocument) => {
        renderedBytes += document.bytes.byteLength;
        return renderedBytes > input.maxBytes
          ? Effect.fail(new ReadLimitExceededError({ limit: input.maxBytes }))
          : Effect.succeed(document);
      };
      const invoicePdfs = yield* Effect.forEach(issued, (invoice) =>
        renderInvoicePdfFile(
          invoice.document,
          invoice.recordedPayment,
          invoice.partialCredits
        ).pipe(
          Effect.flatMap(({ fileName, bytes }) =>
            withinBudget({ kind: "invoice", fileName, bytes })
          )
        )
      );
      const partialCreditIds = issued.flatMap((invoice) =>
        (invoice.partialCredits ?? []).map((credit) => credit.id)
      );
      const partialCreditPdfs = yield* Effect.forEach(
        partialCreditIds,
        Effect.fnUntraced(function* (creditNoteId) {
          if (!reads.loadPartialCreditDocument) {
            return yield* new MissingCorrectiveDocumentError();
          }
          const document = yield* reads.loadPartialCreditDocument(creditNoteId);
          if (!document) return yield* new MissingCorrectiveDocumentError();
          const { fileName, bytes } =
            yield* renderCorrectiveDocumentPdfFile(document);
          return yield* withinBudget({
            kind: "corrective-document",
            fileName,
            bytes,
          });
        })
      );
      const correctivePdfs = yield* Effect.forEach(
        issued.filter(({ cancellation }) => cancellation !== null),
        Effect.fnUntraced(function* (invoice) {
          const document = yield* reads.loadCorrectiveDocument(invoice.id);
          if (!document) return yield* new MissingCorrectiveDocumentError();
          const { fileName, bytes } =
            yield* renderCorrectiveDocumentPdfFile(document);
          return yield* withinBudget({
            kind: "corrective-document",
            fileName,
            bytes,
          });
        })
      );
      return [...invoicePdfs, ...partialCreditPdfs, ...correctivePdfs];
    }).pipe(Effect.withSpan("listAccountExportInvoiceDocuments"));
