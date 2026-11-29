export {
  type InvoiceId,
  type InvoiceVariableSymbol,
  invoiceIdSchema,
  invoiceVariableSymbolSchema,
  type ManualInvoiceProvenance,
} from "@deskohub/workspace-domain/features/accounting/manual-invoice";

import { makeManualInvoiceInputSchema } from "@deskohub/workspace-backend/features/accounting/manual-invoice";
import type { ManualInvoiceProvenance } from "@deskohub/workspace-domain/features/accounting/manual-invoice";

export {
  findInvoicePaymentAccount,
  invoiceEnabledCurrencyDefinitions,
  isInvoiceCurrencyPayable,
  type ManualInvoicePayment,
  ManualInvoiceValidationError,
  type NormalizedManualInvoiceInput,
  normalizeManualInvoiceInput,
  normalizeManualInvoiceLines,
} from "@deskohub/workspace-backend/features/accounting/manual-invoice";

import type { AdministrationActor } from "@/features/administrators/administration-source";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { invoiceBuyerSchema } from "./billing-identity";

/** The administrator account issuing a manual invoice, and through what. */
export type ManualInvoiceIssuer = AdministrationActor;

export const toManualInvoiceProvenance = ({
  source,
  administrator,
}: ManualInvoiceIssuer): ManualInvoiceProvenance => ({
  source,
  actor: administrator.email,
});

/** The manual invoice input, validated with the app's localized messages. */
export const manualInvoiceInputSchema = makeManualInvoiceInputSchema({
  buyer: invoiceBuyerSchema,
  deliveryEmail: reservationCustomerEmailSchema,
});
