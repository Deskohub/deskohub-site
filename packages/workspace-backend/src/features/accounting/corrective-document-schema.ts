import { correctiveDocumentNumberSchema } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import { invoiceNumberSchema } from "@deskohub/workspace-domain/features/accounting/invoice";
import { invoiceCancellationCauses } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import { invoiceIdSchema } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { administrationSources } from "@deskohub/workspace-domain/features/administrators/administration-source";
import { instantStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Schema } from "effect";
import { accountingDocumentIdentitySchema } from "./accounting-document-snapshot-schema";
import {
  invoiceSupplierSchema,
  storedInvoiceBuyerSchema,
} from "./invoice-document-schema";

/**
 * Whether money goes back to the buyer: a paid invoice with a positive total
 * is refunded; an unpaid or non-positive one leaves nothing due.
 */
const correctiveDocumentSettlements = ["refund_due", "nothing_due"] as const;

/**
 * The immutable accounting record that cancels one issued invoice in full.
 * It copies the parties and lines of the cancelled document, never current
 * data, and negates every amount. Like the invoice document it is versionless
 * and decoded strictly.
 */
export const correctiveDocumentSchema = Schema.Struct({
  documentKind: Schema.Literal("invoice-cancellation"),
  documentNumber: correctiveDocumentNumberSchema,
  issuedAt: instantStringSchema,
  locale: accountingDocumentIdentitySchema.fields.locale,
  dotyposCustomerId: accountingDocumentIdentitySchema.fields.dotyposCustomerId,
  cause: Schema.Literals(invoiceCancellationCauses),
  correctedInvoice: Schema.Struct({
    invoiceId: invoiceIdSchema,
    invoiceNumber: invoiceNumberSchema,
    issuedAt: instantStringSchema,
  }),
  supplier: invoiceSupplierSchema,
  buyer: storedInvoiceBuyerSchema,
  currency: Schema.NonEmptyString,
  /** Each line of the cancelled invoice with its amount negated, exact decimal text. */
  lines: Schema.Array(
    Schema.Struct({
      description: Schema.NonEmptyString,
      amount: Schema.String,
    })
  ).check(Schema.isMinLength(1)),
  /** The cancelled invoice's total, negated, exact decimal text. */
  total: Schema.String,
  settlement: Schema.Literals(correctiveDocumentSettlements),
  provenance: Schema.Struct({
    source: Schema.Literals(administrationSources),
    /** The cancelling administrator's login email. */
    actor: Schema.NonEmptyString,
    system: Schema.Literal("deskohub-workspace"),
    generatedAt: instantStringSchema,
  }),
}).annotate({
  identifier: "CorrectiveDocument",
  description:
    "Immutable facts of a corrective document cancelling an issued invoice.",
});

export type CorrectiveDocument = typeof correctiveDocumentSchema.Type;

export const decodeCorrectiveDocument = Schema.decodeUnknownEffect(
  correctiveDocumentSchema,
  { onExcessProperty: "error" }
);
