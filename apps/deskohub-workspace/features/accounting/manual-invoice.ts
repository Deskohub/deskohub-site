export {
  type InvoiceId,
  invoiceIdSchema,
  invoiceVariableSymbolSchema,
} from "@deskohub/workspace-domain/features/accounting/manual-invoice";

import { makeManualInvoiceInputSchema } from "@deskohub/workspace-backend/features/accounting/manual-invoice";

export {
  findInvoicePaymentAccount,
  type ManualInvoicePayment,
  ManualInvoiceValidationError,
  normalizeManualInvoiceInput,
} from "@deskohub/workspace-backend/features/accounting/manual-invoice";

import { invoiceBuyerSchema } from "@deskohub/workspace-domain/features/accounting/billing-identity.i18n";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";

/** The manual invoice input, validated with the app's localized messages. */
export const manualInvoiceInputSchema = makeManualInvoiceInputSchema({
  buyer: invoiceBuyerSchema,
  deliveryEmail: reservationCustomerEmailSchema,
});
