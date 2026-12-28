import {
  correctiveDocumentIdSchema,
  correctiveDocumentNumberSchema,
} from "@deskohub/workspace-domain/features/accounting/corrective-document";
import { invoiceNumberSchema } from "@deskohub/workspace-domain/features/accounting/invoice";
import {
  invoiceCancellationCauses,
  invoicePartialCreditCauses,
} from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import { invoiceIdSchema } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  instantFromIsoStringSchema,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Schema } from "effect";
import { invoiceDocumentSchema } from "./invoice-document-schema";
import type { Invoice } from "./invoice-record";

export const invoicePartialCreditFactSchema = Schema.Struct({
  id: correctiveDocumentIdSchema,
  documentNumber: correctiveDocumentNumberSchema,
  issuedAt: instantFromIsoStringSchema,
  creditedAmount: Schema.String,
  currency: Schema.String,
  cause: Schema.Literals(invoicePartialCreditCauses),
});

/** An issued invoice as it travels between the backend and the website. */
export const invoiceRecordSchema = Schema.Struct({
  id: invoiceIdSchema,
  workspaceReservationId: Schema.NullOr(Schema.String),
  paymentAttemptId: Schema.NullOr(Schema.String),
  dotyposCustomerId: Schema.String,
  invoiceNumber: invoiceNumberSchema,
  issuedAt: instantFromIsoStringSchema,
  document: invoiceDocumentSchema,
  // A backend deployed before recorded payments leaves it out.
  recordedPayment: Schema.NullOr(
    Schema.Struct({ paidOn: plainDateStringSchema })
  ).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(null))),
  cancellation: Schema.NullOr(
    Schema.Struct({
      cancelledAt: instantFromIsoStringSchema,
      cause: Schema.Literals(invoiceCancellationCauses),
      correctiveDocumentNumber: correctiveDocumentNumberSchema,
    })
  ),
  partialCredits: Schema.Array(invoicePartialCreditFactSchema).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed([]))
  ),
  archivedAt: Schema.NullOr(instantFromIsoStringSchema),
  replacesInvoiceId: Schema.NullOr(invoiceIdSchema),
  replacedByInvoiceId: Schema.NullOr(invoiceIdSchema),
}) satisfies Schema.Codec<Invoice, unknown>;

const legacyInvoiceCancellationCauses = [
  "invoice_cancellation",
  "reservation_cancellation",
] as const;

/**
 * The previous release's wire shape for `CustomerInvoices.list` and
 * `CustomerInvoices.invoice`: omits `partialCredits` and maps
 * `customer_withdrawal` cancellations to `invoice_cancellation`.
 */
export const legacyInvoiceRecordSchema = Schema.Struct({
  id: invoiceIdSchema,
  workspaceReservationId: Schema.NullOr(Schema.String),
  paymentAttemptId: Schema.NullOr(Schema.String),
  dotyposCustomerId: Schema.String,
  invoiceNumber: invoiceNumberSchema,
  issuedAt: instantFromIsoStringSchema,
  document: invoiceDocumentSchema,
  recordedPayment: Schema.NullOr(
    Schema.Struct({ paidOn: plainDateStringSchema })
  ).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(null))),
  cancellation: Schema.NullOr(
    Schema.Struct({
      cancelledAt: instantFromIsoStringSchema,
      cause: Schema.Literals(legacyInvoiceCancellationCauses),
      correctiveDocumentNumber: correctiveDocumentNumberSchema,
    })
  ),
  archivedAt: Schema.NullOr(instantFromIsoStringSchema),
  replacesInvoiceId: Schema.NullOr(invoiceIdSchema),
  replacedByInvoiceId: Schema.NullOr(invoiceIdSchema),
});

export type LegacyInvoiceRecord = typeof legacyInvoiceRecordSchema.Type;

export const toLegacyInvoiceRecord = (
  invoice: Invoice
): LegacyInvoiceRecord => ({
  id: invoice.id,
  workspaceReservationId: invoice.workspaceReservationId,
  paymentAttemptId: invoice.paymentAttemptId,
  dotyposCustomerId: invoice.dotyposCustomerId,
  invoiceNumber: invoice.invoiceNumber,
  issuedAt: invoice.issuedAt,
  document: invoice.document,
  recordedPayment: invoice.recordedPayment,
  cancellation: invoice.cancellation
    ? {
        cancelledAt: invoice.cancellation.cancelledAt,
        cause:
          invoice.cancellation.cause === "reservation_cancellation"
            ? "reservation_cancellation"
            : "invoice_cancellation",
        correctiveDocumentNumber: invoice.cancellation.correctiveDocumentNumber,
      }
    : null,
  archivedAt: invoice.archivedAt,
  replacesInvoiceId: invoice.replacesInvoiceId,
  replacedByInvoiceId: invoice.replacedByInvoiceId,
});
