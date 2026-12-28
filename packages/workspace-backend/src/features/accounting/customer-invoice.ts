import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import * as m from "@deskohub/i18n/paraglide/messages";
import type {
  CorrectiveDocumentId,
  CorrectiveDocumentNumber,
} from "@deskohub/workspace-domain/features/accounting/corrective-document";
import type { InvoiceNumber } from "@deskohub/workspace-domain/features/accounting/invoice";
import type { InvoiceId } from "@deskohub/workspace-domain/features/accounting/manual-invoice";
import {
  remainingInvoiceAmount,
  sumDecimalAmounts,
} from "@deskohub/workspace-domain/features/accounting/partial-refund-credit-note-policy";
import type { WorkspaceCoworkProductTier } from "@deskohub/workspace-domain/features/checkout/product-catalog";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import type { CsvColumn } from "@deskohub/workspace-domain/shared/utils/csv-column";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  type PlainDate,
  plainDateSpanToInstants,
  plainDateStringSchema,
  temporalInstantToPlainDate,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Match } from "effect";
import type { Invoice } from "./invoice.repository";
import {
  type InvoiceDocument,
  isLineItemInvoiceDocument,
} from "./invoice-document-schema";
import {
  getInvoicePaymentStatus,
  getInvoiceSettlement,
  getInvoiceTotal,
  type InvoicePaymentStatus,
  type InvoiceTotal,
} from "./invoice-settlement";

/** The product an invoiced reservation booked. */
type InvoicedProduct =
  | { readonly kind: "cowork"; readonly tier: WorkspaceCoworkProductTier }
  | { readonly kind: "meeting-room" }
  | { readonly kind: "office" }
  | { readonly kind: "table" };

/**
 * What an invoiced reservation booked and the calendar span it invoices, as
 * its invoice froze them. `startsAt` and `endsAt` are ISO instants with
 * `endsAt` exclusive. A booking of whole days (cowork, office) invoices those
 * whole Prague days, midnight to midnight, whatever hours the space is open;
 * a meeting room keeps the instants it was booked for.
 */
export interface InvoicedReservation {
  readonly product: InvoicedProduct;
  readonly startsAt: string;
  readonly endsAt: string;
  /** The office's seats; `null` for a product booked without seats. */
  readonly seats: number | null;
}

/** One partial credit note shown beside a customer's invoice. */
export interface CustomerInvoicePartialCreditSummary {
  readonly id: CorrectiveDocumentId;
  readonly documentNumber: CorrectiveDocumentNumber;
  readonly issuedOn: PlainDate;
  readonly creditedAmount: InvoiceTotal;
}

/**
 * What a customer account shows of one issued invoice. Every fact comes from
 * the issued invoice; no current customer or catalog data joins it.
 */
export interface CustomerInvoiceSummary {
  readonly id: InvoiceId;
  readonly invoiceNumber: InvoiceNumber;
  /** The reservation it invoices; `null` for a manual invoice. */
  readonly workspaceReservationId: WorkspaceReservationId | null;
  /** The workspace (Prague) calendar date the invoice was issued on. */
  readonly issuedOn: PlainDate;
  readonly total: InvoiceTotal;
  readonly paymentStatus: InvoicePaymentStatus;
  /** The due date while the invoice requests payment, else `null`, also once it's cancelled. */
  readonly dueDate: PlainDate | null;
  /**
   * The corrective document that cancelled the invoice, else `null`. A
   * cancelled invoice stays listed, and its own document is unchanged.
   */
  readonly cancellation: {
    readonly correctiveDocumentNumber: CorrectiveDocumentNumber;
  } | null;
  /** Partial credit notes reducing this invoice, oldest first. */
  readonly partialCredits: readonly CustomerInvoicePartialCreditSummary[];
  /** Sum of partial credit notes issued against this invoice (`"0.00"` when none). */
  readonly creditedTotal: InvoiceTotal;
  /** Remaining valid invoice balance (`"0.00"` once cancelled). */
  readonly remainingTotal: InvoiceTotal;
  /** What the invoiced reservation booked; `null` for a manual invoice. */
  readonly reservation: InvoicedReservation | null;
}

/**
 * What the account shows as an invoice's primary status: `cancelled` replaces
 * the payment status once cancelled; a live invoice always keeps its payment
 * status (`paid`, `issued`, `due`, or `overdue`), with partial credit shown
 * separately alongside it.
 */
export type CustomerInvoiceStatus = InvoicePaymentStatus | "cancelled";

const workspaceDays = (startsOn: string, endsOn: string) => {
  const { startsAt, endsAt } = plainDateSpanToInstants({
    startsOn: Temporal.PlainDate.from(startsOn),
    endsOn: Temporal.PlainDate.from(endsOn),
    timeZone: workspaceSiteConstants.location.timeZone,
  });
  return { startsAt: startsAt.toString(), endsAt: endsAt.toString() };
};

/**
 * The reservation an issued document invoices, from the facts it froze at
 * checkout; a manual invoice invoices none.
 */
export const getInvoicedReservation = (
  document: InvoiceDocument
): InvoicedReservation | null => {
  if (isLineItemInvoiceDocument(document)) return null;
  return Match.value(document).pipe(
    Match.when(
      { reservation: { kind: "cowork" } },
      ({ reservation, quote }) => ({
        product: { kind: "cowork", tier: quote.items[0].tier } as const,
        ...workspaceDays(reservation.date, reservation.date),
        seats: null,
      })
    ),
    Match.when(
      { reservation: { kind: "meeting-room" } },
      ({ reservation }) => ({
        product: { kind: "meeting-room" } as const,
        startsAt: reservation.startsAt,
        endsAt: reservation.endsAt,
        seats: null,
      })
    ),
    Match.when({ reservation: { kind: "table" } }, ({ reservation }) => ({
      product: { kind: "table" } as const,
      startsAt: reservation.startsAt,
      endsAt: reservation.endsAt,
      seats: reservation.seats,
    })),
    Match.when({ reservation: { kind: "office" } }, ({ reservation }) => ({
      product: { kind: "office" } as const,
      ...workspaceDays(reservation.startsOn, reservation.endsOn),
      seats: reservation.seats,
    })),
    Match.exhaustive
  );
};

/** `today` is the workspace (Prague) calendar date. */
export const getCustomerInvoiceSummary = (
  invoice: Pick<
    Invoice,
    | "id"
    | "workspaceReservationId"
    | "issuedAt"
    | "document"
    | "recordedPayment"
    | "cancellation"
  > & { readonly partialCredits?: Invoice["partialCredits"] },
  today: PlainDate
): CustomerInvoiceSummary => {
  const total = getInvoiceTotal(invoice.document);
  const partialCredits: readonly CustomerInvoicePartialCreditSummary[] = (
    invoice.partialCredits ?? []
  ).map((credit) => ({
    id: credit.id,
    documentNumber: credit.documentNumber,
    issuedOn: plainDateStringSchema.make(
      temporalInstantToPlainDate({
        instant: credit.issuedAt,
        timeZone: workspaceSiteConstants.location.timeZone,
      }).toString()
    ),
    creditedAmount: {
      amount: credit.creditedAmount,
      currency: credit.currency,
    },
  }));
  const creditedAmount = sumDecimalAmounts(
    partialCredits.map((credit) => credit.creditedAmount.amount)
  );
  const remainingAmount = invoice.cancellation
    ? "0.00"
    : remainingInvoiceAmount({
        invoiceTotal: total.amount,
        alreadyCredited: creditedAmount,
      });

  return {
    id: invoice.id,
    invoiceNumber: invoice.document.invoiceNumber,
    workspaceReservationId:
      invoice.workspaceReservationId === null
        ? null
        : workspaceReservationIdSchema.make(invoice.workspaceReservationId),
    issuedOn: plainDateStringSchema.make(
      temporalInstantToPlainDate({
        instant: invoice.issuedAt,
        timeZone: workspaceSiteConstants.location.timeZone,
      }).toString()
    ),
    total,
    paymentStatus: getInvoicePaymentStatus(
      invoice.document,
      invoice.recordedPayment,
      today,
      invoice.partialCredits
    ),
    // A cancelled invoice or one whose credits cover everything requests no payment.
    dueDate: invoice.cancellation
      ? null
      : Match.value(
          getInvoiceSettlement(
            invoice.document,
            invoice.recordedPayment,
            invoice.partialCredits
          )
        ).pipe(
          Match.tagsExhaustive({
            Paid: () => null,
            NothingDue: () => null,
            PaymentRequested: ({ dueDate }) => dueDate,
          })
        ),
    // Archiving hides an invoice from the administration UI only, so an
    // archived invoice reads here like any other cancelled one.
    cancellation: invoice.cancellation && {
      correctiveDocumentNumber: invoice.cancellation.correctiveDocumentNumber,
    },
    partialCredits,
    creditedTotal: {
      amount: invoice.cancellation ? total.amount : creditedAmount,
      currency: total.currency,
    },
    remainingTotal: {
      amount: remainingAmount,
      currency: total.currency,
    },
    reservation: getInvoicedReservation(invoice.document),
  };
};

export const getCustomerInvoiceStatus = (
  invoice: Pick<CustomerInvoiceSummary, "paymentStatus" | "cancellation">
): CustomerInvoiceStatus =>
  invoice.cancellation !== null ? "cancelled" : invoice.paymentStatus;

/** Whether a live invoice has one or more partial credit notes reducing it. */
export const isCustomerInvoicePartiallyCredited = (
  invoice: Pick<CustomerInvoiceSummary, "cancellation"> & {
    readonly partialCredits?: CustomerInvoiceSummary["partialCredits"];
  }
): boolean =>
  invoice.cancellation === null && (invoice.partialCredits?.length ?? 0) > 0;

export const getCustomerInvoicePartiallyCreditedLabel = (locale: Locale) =>
  m.accountBillingInvoiceStatusPartiallyCredited({}, { locale });

export const getCustomerInvoiceStatusLabel = (
  status: CustomerInvoiceStatus,
  locale: Locale
) =>
  ({
    paid: m.accountBillingInvoiceStatusPaid,
    issued: m.accountBillingInvoiceStatusIssued,
    due: m.accountBillingInvoiceStatusDue,
    overdue: m.accountBillingInvoiceStatusOverdue,
    cancelled: m.accountBillingInvoiceStatusCancelled,
  })[status]({}, { locale });

const hasCreditAdjustment = (
  invoice: Pick<CustomerInvoiceSummary, "cancellation"> & {
    readonly partialCredits?: CustomerInvoiceSummary["partialCredits"];
  }
) => invoice.cancellation !== null || (invoice.partialCredits?.length ?? 0) > 0;

/**
 * The customer's invoice export, one row per invoice. Dates stay ISO calendar
 * dates and totals exact decimals, so spreadsheets read them in any locale.
 */
export const getCustomerInvoiceCsvColumns = (
  locale: Locale
): readonly CsvColumn<CustomerInvoiceSummary>[] => [
  {
    header: m.accountBillingInvoiceColumnNumber({}, { locale }),
    value: (invoice) => invoice.invoiceNumber,
  },
  {
    header: m.accountBillingInvoiceColumnIssueDate({}, { locale }),
    value: (invoice) => invoice.issuedOn,
  },
  {
    header: m.accountBillingInvoiceColumnDueDate({}, { locale }),
    value: (invoice) => invoice.dueDate,
  },
  {
    header: m.accountBillingInvoiceColumnTotal({}, { locale }),
    value: (invoice) => invoice.total.amount,
  },
  {
    header: m.accountBillingInvoiceColumnCurrency({}, { locale }),
    value: (invoice) => invoice.total.currency,
  },
  {
    header: m.accountBillingInvoiceColumnStatus({}, { locale }),
    value: (invoice) =>
      getCustomerInvoiceStatusLabel(getCustomerInvoiceStatus(invoice), locale),
  },
  {
    header: m.accountBillingInvoiceColumnCorrectiveDocument({}, { locale }),
    value: (invoice) => {
      const numbers = [
        ...(invoice.partialCredits ?? []).map(
          (credit) => credit.documentNumber
        ),
        ...(invoice.cancellation
          ? [invoice.cancellation.correctiveDocumentNumber]
          : []),
      ];
      return numbers.length > 0 ? numbers.join("; ") : null;
    },
  },
  {
    header: m.accountBillingInvoiceColumnCreditedAmount({}, { locale }),
    value: (invoice) =>
      hasCreditAdjustment(invoice)
        ? (invoice.creditedTotal?.amount ??
          (invoice.cancellation ? invoice.total.amount : "0.00"))
        : null,
  },
  {
    header: m.accountBillingInvoiceColumnRemainingAmount({}, { locale }),
    value: (invoice) =>
      hasCreditAdjustment(invoice)
        ? (invoice.remainingTotal?.amount ??
          (invoice.cancellation ? "0.00" : invoice.total.amount))
        : null,
  },
];
