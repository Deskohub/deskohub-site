import type { InvoiceDeliveryProgress } from "@deskohub/workspace-domain/features/accounting/invoice-delivery-progress";
import type { InvoiceArchiveError } from "@/features/accounting/invoice-archive";
import type {
  InvoiceCancellationError,
  InvoiceCorrectionSource,
  InvoicePartialCreditCause,
} from "@/features/accounting/invoice-cancellation";
import type { InvoicePaymentError } from "@/features/accounting/invoice-payment";
import {
  type AdministrationCustomerName,
  isInactiveAdministrationCustomer,
} from "@/features/administration/customer-name";
import { getAdministrationCustomerName } from "@/features/administration/customer-presentation";
import { m } from "@/features/administration/i18n";
import type { Locale } from "@/features/i18n";
import type {
  InvoiceAdministrationCancellation,
  InvoiceAdministrationCustomerErrorReason,
  InvoiceAdministrationListItem,
} from "./invoice-administration.service";

/** How far the invoice's emails got, as the list shows and filters it. */
export const getInvoiceDeliveryProgressLabel = (
  progress: InvoiceDeliveryProgress,
  locale: Locale
) =>
  ({
    needs_attention: m.accountingInvoiceDeliveryNeedsResend,
    sending: m.accountingInvoiceDeliverySending,
    sent: m.accountingInvoiceDeliverySent,
  })[progress]({}, { locale });

/** Names how the invoice is paid, as its badge shows and the list filters it. */
export const getInvoicePaymentStatusLabel = (
  status: InvoiceAdministrationListItem["paymentStatus"],
  locale: Locale
) =>
  ({
    paid: m.accountingInvoicePaymentPaid,
    issued: m.accountingInvoicePaymentIssued,
    due: m.accountingInvoicePaymentDue,
    overdue: m.accountingInvoicePaymentOverdue,
  })[status]({}, { locale });

/** Names where the invoice came from; a pass purchase by its product. */
export const getInvoiceSourceLabel = (
  {
    source,
    passProduct,
  }: Pick<InvoiceAdministrationListItem, "passProduct" | "source">,
  locale: Locale
) =>
  passProduct
    ? {
        "entry-pack": m.accountingInvoiceSourceEntryPack,
        unlimited: m.accountingInvoiceSourceUnlimited,
      }[passProduct]({}, { locale })
    : getInvoiceChannelLabel(source, locale);

/** Names the channel an invoice was issued or corrected through. */
export const getInvoiceChannelLabel = (
  source: InvoiceAdministrationListItem["source"] | InvoiceCorrectionSource,
  locale: Locale
) =>
  ({
    "reservation-request": m.accountingInvoiceSourceReservationRequest,
    "post-order-link": m.accountingInvoiceSourcePostOrderLink,
    "pass-purchase": m.accountingInvoiceSourcePassPurchase,
    "admin-ui": m.accountingInvoiceSourceAdminUi,
    "dhw-cli": m.accountingInvoiceSourceDhwCli,
    assistant: m.accountingInvoiceSourceAssistant,
    "customer-withdrawal": m.accountingInvoiceSourceCustomerWithdrawal,
    legacy: m.accountingInvoiceSourceLegacy,
  })[source]({}, { locale });

export const getInvoiceCancellationActorLabel = (
  cancellation: Pick<
    InvoiceAdministrationCancellation,
    "actor" | "initiatedBy"
  >,
  locale: Locale
) =>
  cancellation.initiatedBy === "customer_withdrawal"
    ? m.accountingInvoiceCancellationActorCustomerWithdrawal({}, { locale })
    : cancellation.actor;

export const getInvoiceCancellationChannelLabel = (
  cancellation: Pick<
    InvoiceAdministrationCancellation,
    "source" | "initiatedBy"
  >,
  locale: Locale
) =>
  cancellation.initiatedBy === "customer_withdrawal"
    ? m.accountingInvoiceSourceCustomerWithdrawal({}, { locale })
    : getInvoiceChannelLabel(cancellation.source, locale);

export const getInvoiceCancellationCauseLabel = (
  cancellation: Pick<
    InvoiceAdministrationCancellation,
    "cause" | "initiatedBy"
  >,
  locale: Locale
) =>
  cancellation.initiatedBy === "customer_withdrawal"
    ? m.accountingInvoiceCancellationCauseWithdrawal({}, { locale })
    : {
        invoice_cancellation: m.accountingInvoiceCancellationCauseInvoice,
        reservation_cancellation:
          m.accountingInvoiceCancellationCauseReservation,
      }[cancellation.cause]({}, { locale });

export const getInvoicePartialCreditCauseLabel = (
  cause: InvoicePartialCreditCause,
  locale: Locale
) =>
  ({
    partial_credit: m.accountingInvoicePartialCreditCausePartial,
    customer_withdrawal: m.accountingInvoicePartialCreditCauseWithdrawal,
  })[cause]({}, { locale });

/** The operator message for a rejected customer or billing detail. */
export const getInvoiceCustomerErrorMessage = (
  reason: InvoiceAdministrationCustomerErrorReason,
  locale: Locale
) =>
  ({
    "billing-details-invalid": m.accountingInvoiceBillingDetailsInvalid,
    "currency-not-payable": m.accountingInvoiceCurrencyNotPayable,
    "customer-deleted": m.accountingInvoiceCustomerInactive,
    "customer-email-ambiguous": m.accountingInvoiceCustomerEmailAmbiguous,
    "customer-id-invalid": m.accountingInvoiceCustomerIdInvalid,
    "customer-id-missing": m.accountingInvoiceCustomerIdMissing,
    "invoice-id-reused": m.accountingInvoiceIdReused,
  })[reason]({}, { locale });

/** The operator message for a refused or failed invoice cancellation or credit note. */
export const getInvoiceCancellationErrorMessage = (
  code: InvoiceCancellationError["code"],
  locale: Locale
) =>
  ({
    not_found: m.accountingInvoiceNotFound,
    already_cancelled: m.accountingInvoiceCancelErrorAlreadyCancelled,
    invalid_credit_amount: m.accountingInvoiceCancelErrorInvalidCreditAmount,
    event_date_in_future: m.accountingInvoiceCancelErrorEventDateInFuture,
    event_date_before_invoice:
      m.accountingInvoiceCancelErrorEventDateBeforeInvoice,
    reservation_confirmation_required:
      m.accountingInvoiceCancelErrorReservationConfirmationRequired,
    reservation_cancellation_in_progress:
      m.accountingInvoiceCancelErrorReservationCancellationInProgress,
    confirmation_stale: m.accountingInvoiceCancelErrorConfirmationStale,
    document_unavailable: m.accountingInvoiceCancelErrorDocumentUnavailable,
    persistence_failed: m.accountingInvoiceCancelErrorPersistenceFailed,
  })[code]({}, { locale });

/** The operator message for a refused hide. */
export const getInvoiceArchiveErrorMessage = (
  code: InvoiceArchiveError["code"],
  locale: Locale
) =>
  ({
    not_found: m.accountingInvoiceNotFound,
    not_cancelled: m.accountingInvoiceHideErrorNotCancelled,
  })[code]({}, { locale });

/** The operator message for a refused payment. */
export const getInvoicePaymentErrorMessage = (
  code: InvoicePaymentError["code"],
  locale: Locale
) =>
  ({
    not_found: m.accountingInvoiceNotFound,
    cancelled: m.accountingInvoiceMarkPaidErrorCancelled,
    already_paid: m.accountingInvoiceMarkPaidErrorAlreadyPaid,
    payment_not_requested: m.accountingInvoiceMarkPaidErrorNotRequested,
    payment_date_in_future: m.accountingInvoiceMarkPaidErrorFutureDate,
  })[code]({}, { locale });

/** Names a customer in the operator's language: the deleted or expired placeholder, the name, or "Unnamed customer". */
export const getInvoiceCustomerName = (
  customer: AdministrationCustomerName,
  locale: Locale
) => {
  if (isInactiveAdministrationCustomer(customer))
    return getAdministrationCustomerName(customer, locale);
  return customer.hasName
    ? customer.displayName
    : m.accountingUnnamedCustomer({}, { locale });
};
