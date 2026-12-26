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
import { instantFromIsoStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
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
  cancellation: Schema.NullOr(
    Schema.Struct({
      cancelledAt: instantFromIsoStringSchema,
      cause: Schema.Literals(invoiceCancellationCauses),
      correctiveDocumentNumber: correctiveDocumentNumberSchema,
    })
  ),
  partialCredits: Schema.optionalKey(
    Schema.Array(invoicePartialCreditFactSchema)
  ).pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed([]))),
  archivedAt: Schema.NullOr(instantFromIsoStringSchema),
  replacesInvoiceId: Schema.NullOr(invoiceIdSchema),
  replacedByInvoiceId: Schema.NullOr(invoiceIdSchema),
}) satisfies Schema.Codec<Invoice, unknown>;
