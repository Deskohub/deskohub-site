import {
  type CustomerInvoiceStatus,
  type CustomerInvoiceSummary,
  getCustomerInvoiceStatus,
  getCustomerInvoiceStatusLabel,
} from "@deskohub/workspace-backend/features/accounting/customer-invoice";
import { type Locale, m } from "@/features/i18n";
import type { CsvColumn } from "@/shared/utils/csv";

export {
  type CustomerInvoiceStatus,
  type CustomerInvoiceSummary,
  getCustomerInvoiceStatus,
  getCustomerInvoiceStatusLabel,
  getCustomerInvoiceSummary,
  getInvoicedReservation,
  type InvoicedReservation,
} from "@deskohub/workspace-backend/features/accounting/customer-invoice";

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
    value: (invoice) => invoice.cancellation?.correctiveDocumentNumber ?? null,
  },
];
