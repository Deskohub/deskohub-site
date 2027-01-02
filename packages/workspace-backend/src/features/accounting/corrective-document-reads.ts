import type {
  CorrectiveDocumentId,
  CorrectiveDocumentNumber,
} from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import type { WithdrawalId } from "@deskohub/workspace-domain/features/withdrawal/withdrawal-identifiers";
import {
  instantStringSchema,
  temporalInstantToIsoString,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  correctiveDocuments,
  invoiceCancellations,
  invoicePartialCredits,
} from "../../db/schema";
import {
  type CorrectiveDocument,
  type LegacyCorrectiveDocument,
  legacyCorrectiveDocumentSchema,
  type StoredPartialCreditDocument,
  storedPartialCreditDocumentSchema,
} from "./corrective-document-schema";
import { sealedAccountingJson } from "./sealed-accounting-json";

/**
 * Full-cancellation corrective documents, sealed in the previous-release
 * strict JSON shape beside their numbering and dedicated metadata columns so
 * rolling deploys and rollbacks never fail strict decoding.
 */
export const sealedCorrectiveDocuments = sealedAccountingJson({
  label: "Corrective document",
  table: correctiveDocuments,
  keyId: correctiveDocuments.keyId,
  ciphertext: correctiveDocuments.encryptedDocument,
  plaintext: {
    cancelledInvoiceId: correctiveDocuments.cancelledInvoiceId,
    eventAt: correctiveDocuments.eventAt,
    refundedAt: correctiveDocuments.refundedAt,
    priorCorrectiveDocumentNumbers:
      correctiveDocuments.priorCorrectiveDocumentNumbers,
  },
  encode: (document: LegacyCorrectiveDocument) => document,
  schema: legacyCorrectiveDocumentSchema,
});

/**
 * Partial credit note documents, sealed in the previous-release strict JSON
 * shape beside their numbering, amount, and dedicated `refunded_at` column so
 * rolling deploys and rollbacks never fail strict decoding.
 */
export const sealedPartialCreditDocuments = sealedAccountingJson({
  label: "Partial credit note",
  table: invoicePartialCredits,
  keyId: invoicePartialCredits.keyId,
  ciphertext: invoicePartialCredits.encryptedDocument,
  plaintext: {
    id: invoicePartialCredits.id,
    invoiceId: invoicePartialCredits.invoiceId,
    refundedAt: invoicePartialCredits.refundedAt,
  },
  encode: (document: StoredPartialCreditDocument) => document,
  schema: storedPartialCreditDocumentSchema,
});

/**
 * Rehydrates a full-cancellation `CorrectiveDocument` from its sealed
 * compatibility JSON plus the immutable extension columns on
 * `corrective_documents` and `invoice_cancellations.withdrawal_id`.
 */
export const hydrateFullCancellationDocument = (input: {
  readonly document: LegacyCorrectiveDocument;
  readonly eventAt: Temporal.Instant | null;
  readonly refundedAt: Temporal.Instant | null;
  readonly priorCorrectiveDocumentNumbers:
    | readonly CorrectiveDocumentNumber[]
    | null;
  readonly withdrawalId: WithdrawalId | null;
}): CorrectiveDocument => {
  const {
    document,
    eventAt,
    refundedAt,
    priorCorrectiveDocumentNumbers,
    withdrawalId,
  } = input;
  return {
    ...document,
    ...(eventAt !== null && {
      eventAt: instantStringSchema.make(temporalInstantToIsoString(eventAt)),
    }),
    ...(refundedAt !== null &&
      document.settlement === "refund_due" && {
        refundedAt: instantStringSchema.make(
          temporalInstantToIsoString(refundedAt)
        ),
      }),
    ...(priorCorrectiveDocumentNumbers &&
      priorCorrectiveDocumentNumbers.length > 0 && {
        priorCorrectiveDocumentNumbers,
      }),
    ...(withdrawalId !== null && {
      cause: "customer_withdrawal" as const,
      provenance: {
        source: "customer-withdrawal" as const,
        system: document.provenance.system,
        generatedAt: document.provenance.generatedAt,
      },
    }),
  };
};

/**
 * Rehydrates a partial credit note `CorrectiveDocument` from its sealed
 * compatibility JSON plus the immutable `refunded_at` column on
 * `invoice_partial_credits`.
 */
export const hydratePartialCreditDocument = (input: {
  readonly document: StoredPartialCreditDocument;
  readonly refundedAt: Temporal.Instant | null;
}): CorrectiveDocument => ({
  ...input.document,
  ...(input.refundedAt !== null &&
    input.document.settlement === "refund_due" && {
      refundedAt: instantStringSchema.make(
        temporalInstantToIsoString(input.refundedAt)
      ),
    }),
});

/** The corrective document reads that only open documents. */
export const makeCorrectiveDocumentReads = Effect.gen(function* () {
  const { db } = yield* WorkspaceDatabase;
  const sealed = yield* sealedCorrectiveDocuments;
  const sealedPartial = yield* sealedPartialCreditDocuments;
  return {
    /**
     * Decrypts the corrective document that cancelled the invoice and
     * rehydrates its withdrawal attribution, accounting event date, and prior
     * partial credit note references; null for a live invoice.
     */
    findForInvoice: Effect.fnUntraced(function* (invoiceId: InvoiceId) {
      const opened = yield* sealed.open({
        reference: { type: "invoiceId", id: invoiceId },
        where: eq(correctiveDocuments.cancelledInvoiceId, invoiceId),
      });
      if (!opened) return null;
      const [cancellation] = yield* db
        .select({ withdrawalId: invoiceCancellations.withdrawalId })
        .from(invoiceCancellations)
        .where(eq(invoiceCancellations.invoiceId, invoiceId))
        .limit(1);
      return hydrateFullCancellationDocument({
        document: opened.value,
        eventAt: opened.plaintext.eventAt,
        refundedAt: opened.plaintext.refundedAt,
        priorCorrectiveDocumentNumbers:
          opened.plaintext.priorCorrectiveDocumentNumbers,
        withdrawalId: cancellation?.withdrawalId ?? null,
      });
    }),
    /**
     * Decrypts one partial credit note by id; null when absent.
     */
    findPartialCredit: (partialCreditId: CorrectiveDocumentId) =>
      sealedPartial
        .open({
          reference: { type: "correctiveDocumentId", id: partialCreditId },
          where: eq(invoicePartialCredits.id, partialCreditId),
        })
        .pipe(
          Effect.map((opened) =>
            opened
              ? hydratePartialCreditDocument({
                  document: opened.value,
                  refundedAt: opened.plaintext.refundedAt,
                })
              : null
          )
        ),
  };
});
