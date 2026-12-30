import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import type { SavedCardView } from "@deskohub/workspace-backend/features/account/saved-cards";
import {
  customerInputParseOptions,
  customerProfileSchemas,
} from "@deskohub/workspace-customer-api";
import { Schema } from "effect";
import type { CorrectiveDocumentNumber } from "@/features/accounting/corrective-document";
import type { CustomerInvoiceSummary } from "@/features/accounting/customer-invoice";
import { defaultPhoneRegion } from "@/features/i18n/phone-region";

export type {
  CustomerReservationHistory,
  CustomerReservationParty,
  CustomerReservationStatus,
  CustomerReservationSummary,
} from "@deskohub/workspace-backend/features/account/customer-reservation-history";
export type {
  CustomerProfile,
  CustomerProfileCompletionInput,
  CustomerProfileCompletionSave,
  CustomerProfileInput,
  CustomerProfileSave,
  ProfileCompletionReferralOutcome,
} from "@deskohub/workspace-customer-api";
export type { CustomerAvatarPresentation } from "@deskohub/workspace-domain/features/account/account-presentation";

/*
 * The profile schemas are the customer API's, so the account forms and the
 * mobile app validate a profile identically. A phone typed without a country
 * calling code reads in the default region of the visitor's locale. The forms
 * submit the phone number they read in the page's locale, so an action whose
 * locale has since moved to a saved preference still saves that number.
 */
const customerProfileContracts = (locale: Locale) =>
  customerProfileSchemas(defaultPhoneRegion(locale));

/** The profile save a visitor in `locale` submits. */
export const updateCustomerProfileSchema = (locale: Locale) =>
  customerProfileContracts(locale).save;

/** The first-time completion a visitor in `locale` submits. */
export const completeCustomerProfileSchema = (locale: Locale) =>
  customerProfileContracts(locale).completionSave;

/** The profile save the update action reads from a request in `locale`. */
export const updateCustomerProfileStandardSchema = (locale: Locale) =>
  Schema.toStandardSchemaV1(updateCustomerProfileSchema(locale), {
    parseOptions: customerInputParseOptions,
  });

/** The completion save the completion action reads from a request in `locale`. */
export const completeCustomerProfileStandardSchema = (locale: Locale) =>
  Schema.toStandardSchemaV1(completeCustomerProfileSchema(locale), {
    parseOptions: customerInputParseOptions,
  });

/**
 * One issued invoice as the account shows it: its facts, the same facts
 * formatted on the server in the page's locale, and its PDF download.
 */
export interface CustomerInvoiceHistoryItem {
  readonly invoice: CustomerInvoiceSummary;
  readonly display: {
    readonly issuedOn: string;
    readonly total: string;
    readonly creditedTotal?: string;
    readonly remainingTotal?: string;
    readonly status: string;
    readonly partiallyCredited?: string;
    /** `null` while the invoice requests no payment. */
    readonly dueDate: string | null;
  };
  readonly pdfPath: string;
  /** The corrective document that cancelled the invoice, else `null`. */
  readonly correctiveDocument: {
    readonly documentNumber: CorrectiveDocumentNumber;
    readonly pdfPath: string;
  } | null;
  /** Partial credit notes reducing this invoice, oldest first. */
  readonly partialCredits?: readonly {
    readonly documentNumber: CorrectiveDocumentNumber;
    readonly creditedAmount: string;
    readonly pdfPath: string;
  }[];
}

/**
 * The account's issued invoices: `unavailable` when the session has no
 * active account whose invoices it may see, `failed` when they couldn't be
 * read.
 */
export type CustomerInvoiceHistory =
  | {
      readonly kind: "populated";
      readonly invoices: readonly CustomerInvoiceHistoryItem[];
      readonly exportPath: string;
    }
  | { readonly kind: "empty" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "failed" };

export type { SavedCardView } from "@deskohub/workspace-backend/features/account/saved-cards";

/**
 * The account's saved payment cards: `failed` when Nexi or the database
 * couldn't list them, never an empty list in their place.
 */
export type CustomerSavedCards =
  | {
      readonly kind: "loaded";
      readonly cards: readonly SavedCardView[];
    }
  | { readonly kind: "failed" };
