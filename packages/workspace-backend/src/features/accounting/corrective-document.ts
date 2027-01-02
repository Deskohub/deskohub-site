import * as m from "@deskohub/i18n/paraglide/messages";
import type { CorrectiveDocumentNumber } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type {
  InvoiceCorrectionActor,
  InvoicePartialCreditFact,
} from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import type { RecordedInvoicePayment } from "@deskohub/workspace-domain/features/accounting/invoice-payment";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  remainingInvoiceAmount,
  sumDecimalAmounts,
} from "@deskohub/workspace-domain/features/accounting/partial-refund-credit-note-policy";
import {
  instantStringSchema,
  temporalInstantToIsoString,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { BigDecimal } from "effect";
import type {
  CorrectiveDocument,
  CorrectiveDocumentCause,
} from "./corrective-document-schema";
import type { InvoiceDocument } from "./invoice-document-schema";
import { getInvoiceStatedLines } from "./invoice-presentation";
import { getInvoiceSettlement, getInvoiceTotal } from "./invoice-settlement";

const negateDecimal = (amount: string) =>
  BigDecimal.format(BigDecimal.negate(BigDecimal.fromStringUnsafe(amount)));

export type MakeCorrectiveDocumentInput = {
  readonly invoice: {
    readonly id: InvoiceId;
    readonly document: InvoiceDocument;
    readonly recordedPayment: RecordedInvoicePayment | null;
  };
  readonly cause: CorrectiveDocumentCause;
  readonly actor: InvoiceCorrectionActor;
  readonly documentNumber: CorrectiveDocumentNumber;
  readonly issuedAt: Temporal.Instant;
  readonly eventAt?: Temporal.Instant;
  /**
   * Recorded refund instant frozen at issuance when the credited amount had
   * already been refunded. Only kept when settlement is `refund_due`.
   */
  readonly refundedAt?: Temporal.Instant;
  /**
   * When set, builds a partial credit note for this exact positive decimal
   * amount instead of cancelling the invoice in full.
   */
  readonly partialCreditAmount?: string;
  /**
   * Prior partial credits already issued against the invoice. When non-empty
   * during a full cancellation, only the remaining uncredited balance is
   * reversed.
   */
  readonly priorPartialCredits?: readonly Pick<
    InvoicePartialCreditFact,
    "documentNumber" | "creditedAmount"
  >[];
};

/**
 * Builds the corrective document that cancels or partially credits an issued
 * invoice, issued at the allocated instant under its allocated number.
 */
export const makeCorrectiveDocument = (
  input: MakeCorrectiveDocumentInput
): CorrectiveDocument => {
  const { document, recordedPayment } = input.invoice;
  const total = getInvoiceTotal(document);
  const issuedAt = instantStringSchema.make(
    temporalInstantToIsoString(input.issuedAt)
  );
  const eventAt = input.eventAt
    ? instantStringSchema.make(temporalInstantToIsoString(input.eventAt))
    : undefined;
  const refundedAt = input.refundedAt
    ? instantStringSchema.make(temporalInstantToIsoString(input.refundedAt))
    : undefined;
  const paid = getInvoiceSettlement(document, recordedPayment)._tag === "Paid";
  const provenance: CorrectiveDocument["provenance"] =
    input.actor.source === "customer-withdrawal"
      ? {
          source: "customer-withdrawal",
          system: "deskohub-workspace",
          generatedAt: issuedAt,
        }
      : {
          source: input.actor.source,
          actor: input.actor.administrator.email,
          system: "deskohub-workspace",
          generatedAt: issuedAt,
        };

  if (input.partialCreditAmount !== undefined) {
    const positiveAmount = BigDecimal.isPositive(
      BigDecimal.fromStringUnsafe(input.partialCreditAmount)
    );
    const lineDescription =
      input.cause === "customer_withdrawal"
        ? m.correctiveDocumentPartialCreditWithdrawalLine(
            { invoiceNumber: document.invoiceNumber },
            { locale: document.locale }
          )
        : m.correctiveDocumentPartialCreditLine(
            { invoiceNumber: document.invoiceNumber },
            { locale: document.locale }
          );
    return {
      documentKind: "invoice-partial-credit",
      documentNumber: input.documentNumber,
      issuedAt,
      ...(eventAt !== undefined && { eventAt }),
      locale: document.locale,
      dotyposCustomerId: document.dotyposCustomerId,
      cause: input.cause,
      correctedInvoice: {
        invoiceId: input.invoice.id,
        invoiceNumber: document.invoiceNumber,
        issuedAt: document.issuedAt,
      },
      supplier: document.supplier,
      buyer: document.buyer,
      currency: total.currency,
      lines: [
        {
          description: lineDescription,
          amount: negateDecimal(input.partialCreditAmount),
        },
      ],
      total: negateDecimal(input.partialCreditAmount),
      settlement: paid && positiveAmount ? "refund_due" : "nothing_due",
      ...(paid && positiveAmount && refundedAt !== undefined && { refundedAt }),
      provenance,
    };
  }

  const priorPartialCredits = input.priorPartialCredits ?? [];
  if (priorPartialCredits.length > 0) {
    const alreadyCredited = sumDecimalAmounts(
      priorPartialCredits.map((credit) => credit.creditedAmount)
    );
    const remaining = remainingInvoiceAmount({
      invoiceTotal: total.amount,
      alreadyCredited,
    });
    const priorNumbers = priorPartialCredits.map(
      (credit) => credit.documentNumber
    );
    const refunded =
      paid && BigDecimal.isPositive(BigDecimal.fromStringUnsafe(remaining));
    return {
      documentKind: "invoice-cancellation",
      documentNumber: input.documentNumber,
      issuedAt,
      ...(eventAt !== undefined && { eventAt }),
      locale: document.locale,
      dotyposCustomerId: document.dotyposCustomerId,
      cause: input.cause,
      correctedInvoice: {
        invoiceId: input.invoice.id,
        invoiceNumber: document.invoiceNumber,
        issuedAt: document.issuedAt,
      },
      priorCorrectiveDocumentNumbers: priorNumbers,
      supplier: document.supplier,
      buyer: document.buyer,
      currency: total.currency,
      lines: [
        {
          description: m.correctiveDocumentRemainingBalanceLine(
            {
              invoiceNumber: document.invoiceNumber,
              priorDocumentNumbers: priorNumbers.join(", "),
            },
            { locale: document.locale }
          ),
          amount: negateDecimal(remaining),
        },
      ],
      total: negateDecimal(remaining),
      settlement: refunded ? "refund_due" : "nothing_due",
      ...(refunded && refundedAt !== undefined && { refundedAt }),
      provenance,
    };
  }

  const refunded =
    paid && BigDecimal.isPositive(BigDecimal.fromStringUnsafe(total.amount));

  return {
    documentKind: "invoice-cancellation",
    documentNumber: input.documentNumber,
    issuedAt,
    ...(eventAt !== undefined && { eventAt }),
    locale: document.locale,
    dotyposCustomerId: document.dotyposCustomerId,
    cause: input.cause,
    correctedInvoice: {
      invoiceId: input.invoice.id,
      invoiceNumber: document.invoiceNumber,
      issuedAt: document.issuedAt,
    },
    supplier: document.supplier,
    buyer: document.buyer,
    currency: total.currency,
    lines: getInvoiceStatedLines(document).map((line) => ({
      description: line.description,
      amount: negateDecimal(line.amount),
    })),
    total: negateDecimal(total.amount),
    settlement: refunded ? "refund_due" : "nothing_due",
    ...(refunded && refundedAt !== undefined && { refundedAt }),
    provenance,
  };
};
