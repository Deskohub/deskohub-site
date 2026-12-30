import type { InvoiceNumber } from "@deskohub/workspace-domain/features/accounting/invoice";
import type { InvoiceCancellationCause } from "@deskohub/workspace-domain/features/accounting/invoice-cancellation";
import {
  type InvoiceId,
  invoiceIdSchema,
} from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { and, eq, exists, isNotNull, or } from "drizzle-orm";
import { Effect } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import {
  invoiceArchives,
  invoiceCancellations,
  invoiceEmailDeliveries,
  invoices,
} from "../../db/schema";
import { isChainTail } from "./invoice-reads";

/**
 * The reservation's latest invoice as its cancellation shows it: a live one
 * is cancelled with the reservation and may owe the customer a notice.
 */
export interface ReservationInvoiceStanding {
  readonly id: InvoiceId;
  readonly invoiceNumber: InvoiceNumber;
  readonly state: "live" | "cancelled";
  /** Why a cancelled invoice was cancelled; `null` for a live one. */
  readonly cancellationCause: InvoiceCancellationCause | null;
  /** Hidden from the Admin UI, which then shows no link to it. */
  readonly archived: boolean;
  readonly customerNotice: "owed" | "not_owed";
}

/**
 * Reads the reservation's latest invoice without decrypting it; `null`
 * without one. A plain query on the joining client: it runs inside or
 * outside a transaction.
 */
export const readReservationInvoiceStanding = (
  db: WorkspaceDatabase["Service"]["db"],
  reservationId: WorkspaceReservationId
) =>
  db
    .select({
      id: invoices.id,
      invoiceNumber: invoices.invoiceNumber,
      cancellationCause: invoiceCancellations.cause,
      cancellationWithdrawalId: invoiceCancellations.withdrawalId,
      archived: exists(
        db
          .select({ invoiceId: invoiceArchives.invoiceId })
          .from(invoiceArchives)
          .where(eq(invoiceArchives.invoiceId, invoices.id))
      ),
      // The SQL twin of `isCustomerCancellationNoticeOwed`: the customer's
      // invoice email was ever accepted, or is being delivered.
      customerNoticeOwed: exists(
        db
          .select({ invoiceId: invoiceEmailDeliveries.invoiceId })
          .from(invoiceEmailDeliveries)
          .where(
            and(
              eq(invoiceEmailDeliveries.invoiceId, invoices.id),
              eq(invoiceEmailDeliveries.audience, "customer"),
              or(
                isNotNull(invoiceEmailDeliveries.acceptedAt),
                eq(invoiceEmailDeliveries.state, "processing")
              )
            )
          )
      ),
    })
    .from(invoices)
    .leftJoin(
      invoiceCancellations,
      eq(invoiceCancellations.invoiceId, invoices.id)
    )
    .where(and(eq(invoices.workspaceReservationId, reservationId), isChainTail))
    .limit(1)
    .pipe(
      Effect.map(([row]): ReservationInvoiceStanding | null =>
        row
          ? {
              id: invoiceIdSchema.make(row.id),
              invoiceNumber: row.invoiceNumber,
              state: row.cancellationCause !== null ? "cancelled" : "live",
              cancellationCause:
                row.cancellationWithdrawalId !== null
                  ? "customer_withdrawal"
                  : row.cancellationCause,
              archived: row.archived === true,
              customerNotice:
                row.customerNoticeOwed === true ? "owed" : "not_owed",
            }
          : null
      )
    );

/**
 * Whether restoring the reservation issues a replacement for its latest
 * invoice: the invoice was cancelled with the reservation by an operator. A
 * credit note is never undone, so the restored reservation gets a new invoice
 * instead; one cancelled on its own or by a customer withdrawal stays without
 * a replacement.
 */
export const isInvoiceReplacedOnRestoration = (
  standing: ReservationInvoiceStanding | null
) => standing?.cancellationCause === "reservation_cancellation";
