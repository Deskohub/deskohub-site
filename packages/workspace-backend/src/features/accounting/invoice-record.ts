import type { InvoiceNumber } from "@deskohub/workspace-domain/features/accounting/invoice";
import type {
  InvoiceCancellationFact,
  InvoicePartialCreditFact,
} from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import type { RecordedInvoicePayment } from "@deskohub/workspace-domain/features/accounting/invoice-payment";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import type { PaymentAttemptId } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { passPurchases } from "../../db/schema";
import type {
  InvoiceDocument,
  ReservationInvoiceDocument,
} from "./invoice-document-schema";

/** Which invoices a listing reads, by their unencrypted columns. */
export type InvoiceSelection = {
  /** Part of the invoice number, in any case. */
  readonly number?: string;
  readonly customerId?: string;
  readonly reservationId?: string;
  /** The pass whose purchase the invoice bills. */
  readonly passId?: string;
  /** These invoices only. */
  readonly ids?: readonly InvoiceId[];
  readonly excludeArchived?: boolean;
  /**
   * Leaves out what the columns alone prove paid: an order's invoice, and one
   * whose payment was recorded after issuance.
   */
  readonly maybeUnpaid?: boolean;
};

export interface Invoice {
  readonly id: InvoiceId;
  readonly workspaceReservationId: string | null;
  readonly paymentAttemptId: string | null;
  readonly dotyposCustomerId: string;
  readonly invoiceNumber: InvoiceNumber;
  readonly issuedAt: Temporal.Instant;
  readonly document: InvoiceDocument;
  /**
   * The payment recorded after a manual invoice was issued as unpaid, else
   * `null`, also for an invoice whose document states it was paid.
   */
  readonly recordedPayment: RecordedInvoicePayment | null;
  /** `null` while the invoice is live. */
  readonly cancellation: InvoiceCancellationFact | null;
  /** Partial credit notes issued against this invoice, oldest first. */
  readonly partialCredits: readonly InvoicePartialCreditFact[];
  /** When an administrator hid the cancelled invoice from the administration UI. */
  readonly archivedAt: Temporal.Instant | null;
  /** The cancelled invoice of the same reservation that this one replaces. */
  readonly replacesInvoiceId: InvoiceId | null;
  /** The invoice that replaced this cancelled one. */
  readonly replacedByInvoiceId: InvoiceId | null;
}

/**
 * An issued invoice whose document could not be opened, as when it was
 * sealed under another deployment's key: only its unencrypted columns and
 * its standing.
 */
export interface UnreadableInvoice {
  readonly id: InvoiceId;
  readonly invoiceNumber: InvoiceNumber;
  readonly issuedAt: Temporal.Instant;
  /** `null` while the invoice is live. */
  readonly cancellation: InvoiceCancellationFact | null;
  readonly partialCredits: readonly InvoicePartialCreditFact[];
  readonly archivedAt: Temporal.Instant | null;
  readonly replacesInvoiceId: InvoiceId | null;
  readonly replacedByInvoiceId: InvoiceId | null;
}

/** The pass an invoice bills, as it stands now. */
export type InvoicedPass = Pick<
  typeof passPurchases.$inferSelect,
  "product" | "status" | "validUntil"
>;

/**
 * An issued invoice's numbering and source references, read without its
 * document: no decryption, no encrypted bytes and no key id.
 * `documentSnapshotRecordedAt` is when the accounting snapshot of a
 * reservation invoice's payment attempt was recorded; a manual invoice has
 * none. `cancellation` and `partialCredits` carry no actor; `archivedAt` is
 * when the administration hid the cancelled invoice from its own list.
 */
export interface InvoiceMetadata {
  readonly invoiceNumber: InvoiceNumber;
  readonly issuedAt: Temporal.Instant;
  readonly numberingYear: number;
  readonly numberingSequence: number;
  readonly workspaceReservationId: WorkspaceReservationId | null;
  readonly paymentAttemptId: PaymentAttemptId | null;
  readonly documentSnapshotRecordedAt: Temporal.Instant | null;
  readonly cancellation: InvoiceCancellationFact | null;
  readonly partialCredits: readonly InvoicePartialCreditFact[];
  readonly archivedAt: Temporal.Instant | null;
}

export interface ReservationInvoice extends Invoice {
  readonly workspaceReservationId: string;
  readonly paymentAttemptId: string;
  readonly document: ReservationInvoiceDocument;
}
