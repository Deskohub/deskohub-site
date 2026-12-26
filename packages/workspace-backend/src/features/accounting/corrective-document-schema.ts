import { correctiveDocumentNumberSchema } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import { invoiceNumberSchema } from "@deskohub/workspace-domain/features/accounting/invoice";
import {
  invoiceCancellationCauses,
  invoicePartialCreditCauses,
} from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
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
 * Whether money goes back to the buyer: a paid invoice with a positive
 * credited amount is refunded; an unpaid or non-positive one leaves nothing due.
 */
const correctiveDocumentSettlements = ["refund_due", "nothing_due"] as const;

const correctiveDocumentKinds = [
  "invoice-cancellation",
  "invoice-partial-credit",
] as const;

const correctiveDocumentCauses = [
  ...new Set([...invoiceCancellationCauses, ...invoicePartialCreditCauses]),
] as const;

const correctiveDocumentProvenanceSchema = Schema.Union([
  Schema.Struct({
    source: Schema.Literals(administrationSources),
    /** The cancelling or crediting administrator's login email. */
    actor: Schema.NonEmptyString,
    system: Schema.Literal("deskohub-workspace"),
    generatedAt: instantStringSchema,
  }),
  Schema.Struct({
    source: Schema.Literal("customer-withdrawal"),
    system: Schema.Literal("deskohub-workspace"),
    generatedAt: instantStringSchema,
  }),
]);

/**
 * The immutable accounting record that cancels an issued invoice in full or
 * reduces it by a partial credit note. It copies the parties of the corrected
 * document, never current data, and negates every credited amount. Like the
 * invoice document it is versionless and decoded strictly.
 */
export const correctiveDocumentSchema = Schema.Struct({
  documentKind: Schema.Literals(correctiveDocumentKinds),
  documentNumber: correctiveDocumentNumberSchema,
  issuedAt: instantStringSchema,
  /**
   * Date of the underlying accounting event (e.g. customer withdrawal
   * submission), printed when its Prague date differs from `issuedAt`
   * (§ 11 odst. 1 písm. e Act No. 563/1991 Coll.).
   */
  eventAt: Schema.optional(instantStringSchema),
  locale: accountingDocumentIdentitySchema.fields.locale,
  dotyposCustomerId: accountingDocumentIdentitySchema.fields.dotyposCustomerId,
  cause: Schema.Literals(correctiveDocumentCauses),
  correctedInvoice: Schema.Struct({
    invoiceId: invoiceIdSchema,
    invoiceNumber: invoiceNumberSchema,
    issuedAt: instantStringSchema,
  }),
  /**
   * Prior partial credit note numbers already applied against the same
   * invoice, recorded when a subsequent cancellation reverses only the
   * remaining balance.
   */
  priorCorrectiveDocumentNumbers: Schema.optional(
    Schema.Array(correctiveDocumentNumberSchema)
  ),
  supplier: invoiceSupplierSchema,
  buyer: storedInvoiceBuyerSchema,
  currency: Schema.NonEmptyString,
  /** Each credited line with its amount negated, exact decimal text. */
  lines: Schema.Array(
    Schema.Struct({
      description: Schema.NonEmptyString,
      amount: Schema.String,
    })
  ).check(Schema.isMinLength(1)),
  /** The credited total, negated, exact decimal text. */
  total: Schema.String,
  settlement: Schema.Literals(correctiveDocumentSettlements),
  provenance: correctiveDocumentProvenanceSchema,
}).annotate({
  identifier: "CorrectiveDocument",
  description:
    "Immutable facts of a corrective document cancelling or partially crediting an issued invoice.",
});

export type CorrectiveDocument = typeof correctiveDocumentSchema.Type;
export type CorrectiveDocumentCause = CorrectiveDocument["cause"];

export const decodeCorrectiveDocument = Schema.decodeUnknownEffect(
  correctiveDocumentSchema,
  { onExcessProperty: "error" }
);
