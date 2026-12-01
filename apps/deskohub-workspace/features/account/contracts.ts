import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import {
  customerInputParseOptions,
  customerProfileSchemas,
} from "@deskohub/workspace-customer-api";
import { Schema } from "effect";
import type { CorrectiveDocumentNumber } from "@/features/accounting/corrective-document";
import type { CustomerInvoiceSummary } from "@/features/accounting/customer-invoice";
import { defaultPhoneRegion } from "@/features/i18n/phone-region";

/*
 * The profile schemas are the customer API's, so the account forms and the
 * mobile app validate a profile identically. A phone typed without a country
 * calling code reads in the default region of the visitor's locale. The forms
 * submit the phone number they read in the page's locale, so an action whose
 * locale has since moved to a saved preference still saves that number.
 */
export type {
  CustomerProfile,
  CustomerProfileCompletionInput,
  CustomerProfileCompletionSave,
  CustomerProfileInput,
  CustomerProfileSave,
  ProfileCompletionReferralOutcome,
} from "@deskohub/workspace-customer-api";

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

export type {
  CustomerReservationHistory,
  CustomerReservationParty,
  CustomerReservationProduct,
  CustomerReservationStatus,
  CustomerReservationSummary,
} from "@deskohub/workspace-backend/features/account/customer-reservation-history";

/**
 * One issued invoice as the account shows it: its facts, the same facts
 * formatted on the server in the page's locale, and its PDF download.
 */
export interface CustomerInvoiceHistoryItem {
  readonly invoice: CustomerInvoiceSummary;
  readonly display: {
    readonly issuedOn: string;
    readonly total: string;
    readonly status: string;
    /** `null` while the invoice requests no payment. */
    readonly dueDate: string | null;
  };
  readonly pdfPath: string;
  /** The corrective document that cancelled the invoice, else `null`. */
  readonly correctiveDocument: {
    readonly documentNumber: CorrectiveDocumentNumber;
    readonly pdfPath: string;
  } | null;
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

export type CustomerAvatarPresentation =
  | { readonly kind: "hidden" }
  | {
      readonly kind: "available";
      readonly avatar: {
        readonly url: string;
        readonly version?: number;
      } | null;
      /**
       * The browser uploads the image straight to the media provider with
       * signed parameters instead of sending it through the Server Action.
       */
      readonly directUpload?: true;
    };

/**
 * Whether the account page offers deletion: `pending` once it is requested
 * and retryable, `withheld` for a review account or while that can't be
 * ruled out.
 */
export type AccountDeletion = "offered" | "pending" | "withheld";
