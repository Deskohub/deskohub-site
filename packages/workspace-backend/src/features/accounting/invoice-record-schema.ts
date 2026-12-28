import { correctiveDocumentNumberSchema } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import { invoiceNumberSchema } from "@deskohub/workspace-domain/features/accounting/invoice";
import { invoiceCancellationCauses } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import { invoiceIdSchema } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  instantFromIsoStringSchema,
  plainDateStringSchema,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Effect, Schema } from "effect";
import { invoiceDocumentSchema } from "./invoice-document-schema";
import type { Invoice } from "./invoice-record";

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
  archivedAt: Schema.NullOr(instantFromIsoStringSchema),
  replacesInvoiceId: Schema.NullOr(invoiceIdSchema),
  replacedByInvoiceId: Schema.NullOr(invoiceIdSchema),
}) satisfies Schema.Codec<Invoice, unknown>;
