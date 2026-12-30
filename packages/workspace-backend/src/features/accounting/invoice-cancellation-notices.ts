import type { CorrectiveDocumentId } from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type { InvoiceNoticeSummary } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import { Context, type Effect } from "effect";
import type { InvoiceNoticeClaim } from "./invoice-cancellation.repository";
import type { InvoiceEmailDeliveryError } from "./invoice-email-delivery-error";

export interface IInvoiceCancellationNotices {
  /**
   * Sends the cancellation notices claimed for the invoice, each with the
   * corrective document attached, and records each outcome on the notice
   * ledger. A failed notice stays retryable; it never undoes the
   * cancellation.
   */
  readonly deliver: (input: {
    readonly invoiceId: InvoiceId;
    readonly claims: readonly InvoiceNoticeClaim[];
  }) => Effect.Effect<
    { readonly changed: boolean; readonly notices: InvoiceNoticeSummary },
    InvoiceEmailDeliveryError
  >;
  /**
   * Sends the partial-credit notices claimed for one partial credit note,
   * attaching its corrective PDF, and records each outcome on its notice
   * ledger.
   */
  readonly deliverPartialCredit?: (input: {
    readonly invoiceId: InvoiceId;
    readonly partialCreditId: CorrectiveDocumentId;
    readonly claims: readonly InvoiceNoticeClaim[];
  }) => Effect.Effect<
    { readonly changed: boolean; readonly notices: InvoiceNoticeSummary },
    InvoiceEmailDeliveryError
  >;
  /**
   * Claims and sends the customer's notice when the invoice is cancelled or
   * has partial credit notes and its original customer email was accepted
   * after those corrective documents were recorded. Does nothing otherwise.
   */
  readonly ensureOwed: (
    invoiceId: InvoiceId
  ) => Effect.Effect<void, InvoiceEmailDeliveryError>;
}

/**
 * Cancellation and partial-credit notice delivery over the notice ledgers.
 * Each notice is an email with the corrective document attached, rendered by
 * the host, so the host provides it.
 */
export class InvoiceCancellationNotices extends Context.Service<
  InvoiceCancellationNotices,
  IInvoiceCancellationNotices
>()("@deskohub-workspace/accounting/InvoiceCancellationNotices") {}
