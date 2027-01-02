import { Data } from "effect";
import type { CustomerAccountId } from "../account/customer-account";
import {
  type AdministrationActor,
  administrationSources,
} from "../administrators/administration-source";
import type { WithdrawalId } from "../withdrawal/withdrawal-identifiers";
import type {
  CorrectiveDocumentId,
  CorrectiveDocumentNumber,
} from "./corrective-document";
import {
  type InvoiceDeliverySummary,
  type InvoiceEmailDeliveryState,
  wasInvoiceSentTo,
} from "./invoice-email-delivery";
import type { InvoiceId } from "./manual-invoice";

/**
 * Why an invoice was cancelled: an administrator cancelled the invoice
 * itself, cancelled the reservation it bills, or the customer withdrew from
 * the billed contract.
 */
export const invoiceCancellationCauses = [
  "invoice_cancellation",
  "reservation_cancellation",
  "customer_withdrawal",
] as const;

export type InvoiceCancellationCause =
  (typeof invoiceCancellationCauses)[number];

/** Why a partial credit note was issued against an invoice. */
export const invoicePartialCreditCauses = [
  "customer_withdrawal",
  "partial_credit",
] as const;

export type InvoicePartialCreditCause =
  (typeof invoicePartialCreditCauses)[number];

/** Where an invoice cancellation or partial credit note originated. */
export const invoiceCorrectionSources = [
  ...administrationSources,
  "customer-withdrawal",
] as const;

export type InvoiceCorrectionSource = (typeof invoiceCorrectionSources)[number];

/** Who initiated a cancellation or partial credit note. */
export type InvoiceCorrectionActor =
  | AdministrationActor
  | {
      readonly source: "customer-withdrawal";
      readonly customerAccountId: CustomerAccountId;
      readonly withdrawalId: WithdrawalId;
    };

/**
 * What every reader of an invoice learns about its cancellation. It carries
 * no actor, so customer reads can hold it.
 */
export interface InvoiceCancellationFact {
  readonly cancelledAt: Temporal.Instant;
  readonly cause: InvoiceCancellationCause;
  readonly correctiveDocumentNumber: CorrectiveDocumentNumber;
}

/**
 * What every reader of an invoice learns about one partial credit note issued
 * against it. Carries no actor, so customer reads can hold it.
 */
export interface InvoicePartialCreditFact {
  readonly id: CorrectiveDocumentId;
  readonly documentNumber: CorrectiveDocumentNumber;
  readonly issuedAt: Temporal.Instant;
  /** Positive exact decimal amount credited off the invoice (e.g. `"250.00"`). */
  readonly creditedAmount: string;
  readonly currency: string;
  readonly cause: InvoicePartialCreditCause;
}

/**
 * The cancellation notice to one audience: `not_owed` until a notice is
 * claimed for it, then the state of its delivery.
 */
export type InvoiceNoticeStatus = "not_owed" | InvoiceEmailDeliveryState;

export interface InvoiceNoticeSummary {
  readonly customer: InvoiceNoticeStatus;
  readonly internal: InvoiceNoticeStatus;
  /** A notice failed, or its delivery outlived its lease. */
  readonly needsAttention: boolean;
}

/** The operator fact of a cancellation, as administration reads it. */
export interface InvoiceCancellationRecord extends InvoiceCancellationFact {
  readonly invoiceId: InvoiceId;
  readonly source: InvoiceCorrectionSource;
  readonly actor: {
    /** `null` once the account is deleted. */
    readonly accountId: CustomerAccountId | null;
    /**
     * The administrator's login email when they cancelled; `null` for a
     * customer withdrawal (customer login emails are never stored here).
     */
    readonly email: string | null;
  };
  readonly withdrawalId: WithdrawalId | null;
  readonly correctiveDocumentIssuedAt: Temporal.Instant;
  readonly notices: InvoiceNoticeSummary;
}

/** The operator fact of one partial credit note, as administration reads it. */
export interface InvoicePartialCreditRecord extends InvoicePartialCreditFact {
  readonly invoiceId: InvoiceId;
  readonly source: InvoiceCorrectionSource;
  readonly actor: {
    /** `null` once the account is deleted. */
    readonly accountId: CustomerAccountId | null;
    /**
     * The administrator's login email when they credited; `null` for a
     * customer withdrawal (customer login emails are never stored here).
     */
    readonly email: string | null;
  };
  readonly withdrawalId: WithdrawalId | null;
  readonly notices: InvoiceNoticeSummary;
}

/**
 * Whether cancelling or crediting the invoice owes the customer a notice: its
 * invoice email was ever accepted for them, or is being delivered to them.
 */
export const isCustomerCancellationNoticeOwed = (
  summary: Pick<InvoiceDeliverySummary, "customer" | "sentTo">
): boolean =>
  wasInvoiceSentTo(summary, "customer") || summary.customer === "processing";

export class InvoiceCancellationError extends Data.TaggedError(
  "InvoiceCancellationError"
)<{
  readonly code:
    | "not_found"
    | "already_cancelled"
    | "invalid_credit_amount"
    | "event_date_in_future"
    | "event_date_before_invoice"
    | "reservation_confirmation_required"
    | "reservation_cancellation_in_progress"
    | "confirmation_stale"
    | "document_unavailable"
    | "persistence_failed";
  /** `null` when a reservation's invoice could not be looked up. */
  readonly invoiceId: InvoiceId | null;
  readonly message: string;
  readonly cause?: unknown;
}> {}
