import type { AdministrationWorkspaceReservationIdType } from "@deskohub/workspace-admin-api";
import { invoiceIssuedPlainDate } from "@deskohub/workspace-domain/features/accounting/partial-refund-credit-note-policy";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { Effect } from "effect";
import { InvoiceCancellationError } from "@/features/accounting/invoice-cancellation";
import { AdministrationService } from "@/features/administration/administration.service";
import { formatAdministrationReservationDate } from "@/features/administration/formatters";
import { m } from "@/features/administration/i18n";
import {
  getReservationChangeSubject,
  type ReservationChangeSubject,
} from "@/features/administration/reservation-change-subject";
import { getAdministrationReservationProductTitle } from "@/features/administration/reservation-product";
import type { Locale } from "@/features/i18n";
import {
  type InvoiceAdministrationCancellationPlan,
  InvoiceAdministrationService,
} from "./invoice-administration.service";

/** The reservation cancelled with the invoice. */
type InvoiceCancellationReservation = {
  readonly reservationId: AdministrationWorkspaceReservationIdType;
  /** The reservation's product and date, worded for the operator. */
  readonly label: string;
  /** What cancelling the reservation itself shows before it is confirmed. */
  readonly subject: ReservationChangeSubject;
};

/**
 * What the cancel confirmation shows: the warnings for a live invoice, or
 * that the invoice was cancelled meanwhile.
 */
export type InvoiceCancellationPreview =
  | { readonly state: "cancelled" }
  | {
      readonly state: "live";
      readonly invoiceNumber: string;
      readonly customerNotice: InvoiceAdministrationCancellationPlan["customerNotice"];
      /** Set when cancelling the invoice also cancels its reservation. */
      readonly reservation: InvoiceCancellationReservation | null;
      /** Set when the invoice bills an active pass, which stays active. */
      readonly passStaysActive: InvoiceAdministrationCancellationPlan["passStaysActive"];
      readonly total?: string;
      readonly currency?: string;
      readonly creditedAmount?: string;
      readonly remainingAmount?: string;
      readonly partialCreditAllowed?: boolean;
      readonly suggestedCreditAmount?: string | null;
      readonly invoiceIssuedOn?: string;
    };

/**
 * Reads the invoice's cancellation plan as the Admin UI sees it (a hidden
 * invoice is not found) and, when it cancels the reservation too, the
 * reservation facts its cancellation confirms.
 */
export const readInvoiceCancellationPreview = Effect.fn(
  "InvoiceAdministration.readCancellationPreview"
)(function* (invoiceId: string, locale: Locale) {
  const invoices = yield* InvoiceAdministrationService;
  const invoice = yield* invoices.get(invoiceId, { includeArchived: false });
  const plan = invoice.cancellationPlan;
  if (!plan) return { state: "cancelled" } satisfies InvoiceCancellationPreview;
  const reservation =
    plan.reservation === "cancels_reservation" && invoice.reservationId
      ? yield* readCancelledReservation(invoice.reservationId, locale)
      : null;
  return {
    state: "live",
    invoiceNumber: invoice.invoiceNumber,
    customerNotice: plan.customerNotice,
    reservation,
    passStaysActive: plan.passStaysActive,
    total: invoice.total,
    currency: invoice.currency,
    creditedAmount: plan.creditedAmount ?? invoice.creditedAmount ?? "0.00",
    remainingAmount:
      plan.remainingAmount ?? invoice.remainingAmount ?? invoice.total,
    partialCreditAllowed: plan.partialCreditAllowed,
    suggestedCreditAmount: plan.suggestedCreditAmount,
    invoiceIssuedOn: invoiceIssuedPlainDate(
      Temporal.Instant.from(invoice.issuedAt),
      workspaceSiteConstants.location.timeZone
    ),
  } satisfies InvoiceCancellationPreview;
});

const readCancelledReservation = Effect.fn(
  "InvoiceAdministration.readCancelledReservation"
)(function* (
  reservationId: AdministrationWorkspaceReservationIdType,
  locale: Locale
) {
  const administration = yield* AdministrationService;
  const detail = yield* administration.loadReservation(reservationId);
  // The plan reads a missing reservation as already cancelled, so this is a
  // reservation removed between the two reads.
  if (!detail) {
    return yield* new InvoiceCancellationError({
      code: "not_found",
      invoiceId: null,
      message: "The invoice's reservation was not found.",
    });
  }
  return {
    reservationId,
    label: toCancelledReservationLabel(detail.reservation, locale),
    subject: getReservationChangeSubject(detail, locale),
  } satisfies InvoiceCancellationReservation;
});

/** The reservation's product and date, worded for the operator. */
export const toCancelledReservationLabel = (
  reservation: Parameters<typeof formatAdministrationReservationDate>[0],
  locale: Locale
) => {
  const product = getAdministrationReservationProductTitle(
    reservation.product,
    locale
  );
  const date = formatAdministrationReservationDate(reservation, locale);
  return date
    ? m.accountingInvoiceCancelReservationLabel({ product, date }, { locale })
    : product;
};
