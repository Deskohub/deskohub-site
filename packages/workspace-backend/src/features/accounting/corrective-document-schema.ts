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
  /**
   * Recorded refund instant frozen at issuance when the credited amount had
   * already been refunded (`settlement === "refund_due"`). Printed in the
   * settlement text, never as a header date.
   */
  refundedAt: Schema.optional(instantStringSchema),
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

/**
 * The previous-release (`#2300`) strict corrective document shape: supports
 * partial credit notes, `eventAt`, `priorCorrectiveDocumentNumbers`, and
 * `customer_withdrawal`, without `refundedAt`. Sealed inside
 * `invoice_partial_credits.encrypted_document` (with `refunded_at` stored in
 * its dedicated immutable column) and returned to websites that send
 * `x-deskohub-customer-invoice-format: extended` without the newer
 * corrective-document format header.
 */
export const storedPartialCreditDocumentSchema = Schema.Struct({
  documentKind: Schema.Literals(correctiveDocumentKinds),
  documentNumber: correctiveDocumentNumberSchema,
  issuedAt: instantStringSchema,
  eventAt: Schema.optional(instantStringSchema),
  locale: accountingDocumentIdentitySchema.fields.locale,
  dotyposCustomerId: accountingDocumentIdentitySchema.fields.dotyposCustomerId,
  cause: Schema.Literals(correctiveDocumentCauses),
  correctedInvoice: Schema.Struct({
    invoiceId: invoiceIdSchema,
    invoiceNumber: invoiceNumberSchema,
    issuedAt: instantStringSchema,
  }),
  priorCorrectiveDocumentNumbers: Schema.optional(
    Schema.Array(correctiveDocumentNumberSchema)
  ),
  supplier: invoiceSupplierSchema,
  buyer: storedInvoiceBuyerSchema,
  currency: Schema.NonEmptyString,
  lines: Schema.Array(
    Schema.Struct({
      description: Schema.NonEmptyString,
      amount: Schema.String,
    })
  ).check(Schema.isMinLength(1)),
  total: Schema.String,
  settlement: Schema.Literals(correctiveDocumentSettlements),
  provenance: correctiveDocumentProvenanceSchema,
}).annotate({
  identifier: "StoredPartialCreditDocument",
  description:
    "Corrective document shape compatible with previous-release partial-credit strict decoders.",
});

export type StoredPartialCreditDocument =
  typeof storedPartialCreditDocumentSchema.Type;

export const decodeStoredPartialCreditDocument = Schema.decodeUnknownEffect(
  storedPartialCreditDocumentSchema,
  { onExcessProperty: "error" }
);

export const toStoredPartialCreditDocument = (
  document: CorrectiveDocument
): StoredPartialCreditDocument => {
  const { refundedAt: _refundedAt, ...withoutRefundedAt } = document;
  return withoutRefundedAt;
};

const legacyCorrectiveDocumentCauses = [
  "invoice_cancellation",
  "reservation_cancellation",
] as const;

/**
 * The strict full-cancellation corrective document shape accepted by the
 * previous release's `{ onExcessProperty: "error" }` decoders. Stored in
 * `corrective_documents.encrypted_document` and returned on legacy RPC calls
 * so rolling deploys and rollbacks never fail strict decoding.
 */
export const legacyCorrectiveDocumentSchema = Schema.Struct({
  documentKind: Schema.Literal("invoice-cancellation"),
  documentNumber: correctiveDocumentNumberSchema,
  issuedAt: instantStringSchema,
  locale: accountingDocumentIdentitySchema.fields.locale,
  dotyposCustomerId: accountingDocumentIdentitySchema.fields.dotyposCustomerId,
  cause: Schema.Literals(legacyCorrectiveDocumentCauses),
  correctedInvoice: Schema.Struct({
    invoiceId: invoiceIdSchema,
    invoiceNumber: invoiceNumberSchema,
    issuedAt: instantStringSchema,
  }),
  supplier: invoiceSupplierSchema,
  buyer: storedInvoiceBuyerSchema,
  currency: Schema.NonEmptyString,
  lines: Schema.Array(
    Schema.Struct({
      description: Schema.NonEmptyString,
      amount: Schema.String,
    })
  ).check(Schema.isMinLength(1)),
  total: Schema.String,
  settlement: Schema.Literals(correctiveDocumentSettlements),
  provenance: Schema.Struct({
    source: Schema.Literals(administrationSources),
    actor: Schema.NonEmptyString,
    system: Schema.Literal("deskohub-workspace"),
    generatedAt: instantStringSchema,
  }),
}).annotate({
  identifier: "LegacyCorrectiveDocument",
  description:
    "Full-cancellation corrective document shape compatible with previous release strict decoders.",
});

export type LegacyCorrectiveDocument =
  typeof legacyCorrectiveDocumentSchema.Type;

export const decodeLegacyCorrectiveDocument = Schema.decodeUnknownEffect(
  legacyCorrectiveDocumentSchema,
  { onExcessProperty: "error" }
);

/**
 * Projects a full-cancellation corrective document down to the strict
 * previous-release shape: omits `eventAt` and `priorCorrectiveDocumentNumbers`
 * (stored in dedicated columns on `corrective_documents`) and maps customer
 * withdrawals to `invoice_cancellation` with non-PII `customer-withdrawal`
 * actor provenance.
 */
export const toLegacyCorrectiveDocument = (
  document: CorrectiveDocument
): LegacyCorrectiveDocument => ({
  documentKind: "invoice-cancellation",
  documentNumber: document.documentNumber,
  issuedAt: document.issuedAt,
  locale: document.locale,
  dotyposCustomerId: document.dotyposCustomerId,
  cause:
    document.cause === "reservation_cancellation"
      ? "reservation_cancellation"
      : "invoice_cancellation",
  correctedInvoice: document.correctedInvoice,
  supplier: document.supplier,
  buyer: document.buyer,
  currency: document.currency,
  lines: document.lines,
  total: document.total,
  settlement: document.settlement,
  provenance:
    document.provenance.source === "customer-withdrawal"
      ? {
          source: "admin-ui",
          actor: "customer-withdrawal",
          system: document.provenance.system,
          generatedAt: document.provenance.generatedAt,
        }
      : document.provenance,
});
