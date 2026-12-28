"use server";

import {
  AdministrationInvoiceCancellationInput,
  AdministrationInvoiceCreateInput,
  AdministrationInvoiceId,
  AdministrationInvoicePartialCreditInput,
  AdministrationInvoicePaymentInput,
} from "@deskohub/workspace-admin-api";
import { Effect, Layer, Match, Schema } from "effect";
import { administrationRpcChange } from "@/features/admin-cli/administration-action-record.server";
import { administrationHref } from "@/features/administration/administration-href";
import { customerSearchQuerySchema } from "@/features/administration/customer-search-query";
import { m } from "@/features/administration/i18n";
import { getReservationCancellationErrorMessage } from "@/features/administration/reservation-error-messages";
import { defineAdministrationAction } from "@/features/administrators/server/administration-request.server";
import type { WorkspaceActionFailureCopy } from "@/shared/backend/workspace-action";
import type { InvoiceAdministrationCancelResult } from "./invoice-administration.service";
import {
  archiveAdministrationInvoice as archiveInvoice,
  cancelAdministrationInvoice as cancelInvoice,
  createAdministrationInvoice as createInvoice,
  creditAdministrationInvoice as creditInvoice,
  markAdministrationInvoicePaid as markInvoicePaid,
  previewAdministrationInvoice as previewInvoice,
  previewAdministrationInvoiceCancellation as previewInvoiceCancellation,
  retryAdministrationInvoice as retryInvoice,
  searchAdministrationInvoiceCustomers as searchInvoiceCustomers,
} from "./invoice-administration-transport.server";
import {
  getInvoiceArchiveErrorMessage,
  getInvoiceCancellationErrorMessage,
  getInvoiceCustomerErrorMessage,
  getInvoicePaymentErrorMessage,
} from "./invoice-display";

const strict = { errors: "all", onExcessProperty: "error" } as const;

const failureCopy: WorkspaceActionFailureCopy = {
  timeout: m.accountingActionTimedOut,
  unexpected: m.accountingActionFailedUnexpectedly,
};

const invoiceCreateInputSchema = Schema.toStandardSchemaV1(
  AdministrationInvoiceCreateInput,
  { parseOptions: strict }
);

const invoiceIdInputSchema = Schema.toStandardSchemaV1(
  Schema.Struct({ invoiceId: AdministrationInvoiceId }),
  { parseOptions: strict }
);

const invoicePaymentInputSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    invoiceId: AdministrationInvoiceId,
    ...AdministrationInvoicePaymentInput.fields,
  }),
  { parseOptions: strict }
);

const invoicePaths = (invoiceId: string) => [
  administrationHref("/[locale]/admin/invoices"),
  administrationHref("/[locale]/admin/invoices/[invoiceId]", { invoiceId }),
];

/** The reservation detail, whose cancellation shows the reservation's invoice. */
const reservationPaths = (reservationId: string | null) =>
  reservationId
    ? [
        administrationHref("/[locale]/admin/reservations/[reservationId]", {
          reservationId,
        }),
      ]
    : [];

const createInvoiceAction = defineAdministrationAction(
  {
    operation: "invoice-administration.create",
    change: (input) =>
      administrationRpcChange("AdminInvoices.createInvoice", input),
    failureCopy,
    schema: invoiceCreateInputSchema,
    logInput: false,
    fallback: m.accountingInvoiceCreateFailed,
    capabilities: Layer.empty,
    // The service messages stay English: the administration API forwards
    // them to `dhw`.
    publicFailure: (cause, locale) =>
      Match.value(cause).pipe(
        Match.tag("InvoiceAdministrationCustomerError", ({ reason }) =>
          getInvoiceCustomerErrorMessage(reason, locale)
        ),
        Match.tag("InvoiceAdministrationInProgressError", () =>
          m.accountingInvoiceCreateInProgress({}, { locale })
        ),
        Match.orElse(() => undefined)
      ),
    revalidates: (_input, { invoiceId }: { readonly invoiceId: string }) =>
      invoicePaths(invoiceId),
  },
  (input, { locale }) => createInvoice(locale, input)
);

const previewInvoiceAction = defineAdministrationAction(
  {
    operation: "invoice-administration.preview",
    change: (input) =>
      administrationRpcChange("AdminInvoices.previewInvoice", input),
    failureCopy,
    schema: invoiceCreateInputSchema,
    logInput: false,
    fallback: m.accountingInvoiceFormPreviewError,
    capabilities: Layer.empty,
  },
  Effect.fn(function* (input, { locale }) {
    const pdf = yield* previewInvoice(locale, input);
    return {
      dataUrl: `data:application/pdf;base64,${Buffer.from(pdf).toString("base64")}`,
    };
  })
);

const searchCustomersAction = defineAdministrationAction(
  {
    operation: "invoice-administration.search-customers",
    change: (input) =>
      administrationRpcChange("AdminInvoices.searchInvoiceCustomers", input),
    failureCopy,
    schema: customerSearchQuerySchema,
    logInput: false,
    fallback: m.accountingInvoiceCustomerSearchUnavailable,
    capabilities: Layer.empty,
  },
  (input, { locale }) => searchInvoiceCustomers(locale, input.query)
);

const retryInvoiceAction = defineAdministrationAction(
  {
    operation: "invoice-administration.retry-delivery",
    change: (input) =>
      administrationRpcChange("AdminInvoices.resendInvoice", input),
    failureCopy,
    schema: invoiceIdInputSchema,
    fallback: m.accountingInvoiceRetryDeliveryError,
    capabilities: Layer.empty,
    publicFailure: (cause, locale) =>
      Match.value(cause).pipe(
        Match.tag("InvoiceEmailAlreadyAcceptedError", () =>
          m.accountingInvoiceRetryAlreadyAccepted({}, { locale })
        ),
        Match.orElse(() => undefined)
      ),
    revalidates: (
      { invoiceId },
      { reservationId }: { readonly reservationId: string | null }
    ) => [...invoicePaths(invoiceId), ...reservationPaths(reservationId)],
  },
  (input, { locale }) => retryInvoice(locale, input.invoiceId)
);

const invoiceCancellationInputSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    invoiceId: AdministrationInvoiceId,
    ...AdministrationInvoiceCancellationInput.fields,
  }),
  { parseOptions: strict }
);

const previewInvoiceCancellationAction = defineAdministrationAction(
  {
    operation: "invoice-administration.cancellation-preview",
    change: (input) =>
      administrationRpcChange(
        "AdminInvoices.previewInvoiceCancellation",
        input
      ),
    failureCopy,
    schema: invoiceIdInputSchema,
    fallback: m.accountingInvoiceCancelPreviewFailed,
    capabilities: Layer.empty,
    publicFailure: (cause, locale) =>
      Match.value(cause).pipe(
        Match.tag("InvoiceAdministrationNotFoundError", () =>
          m.accountingInvoiceNotFound({}, { locale })
        ),
        Match.tag("InvoiceCancellationError", ({ code }) =>
          getInvoiceCancellationErrorMessage(code, locale)
        ),
        Match.orElse(() => undefined)
      ),
  },
  ({ invoiceId }, { locale }) => previewInvoiceCancellation(locale, invoiceId)
);

type CancelledReservation = NonNullable<
  InvoiceAdministrationCancelResult["reservation"]
>;

/** What the cancel dialog reports once the invoice is cancelled. */
type InvoiceCancellationActionResult = {
  readonly outcome: InvoiceAdministrationCancelResult["outcome"];
  readonly correctiveDocumentNumber: string;
  /** Set when the invoice's reservation was cancelled with it. */
  readonly reservationId: CancelledReservation["reservationId"] | null;
  readonly reservationEmail: CancelledReservation["email"] | null;
};

const cancelInvoiceAction = defineAdministrationAction(
  {
    operation: "invoice-administration.cancel",
    change: (input) =>
      administrationRpcChange("AdminInvoices.cancelInvoice", input),
    failureCopy,
    schema: invoiceCancellationInputSchema,
    fallback: m.accountingInvoiceCancelFailed,
    capabilities: Layer.empty,
    // The service messages stay English: the administration API forwards
    // them to `dhw`.
    publicFailure: (cause, locale) =>
      Match.value(cause).pipe(
        Match.tag("InvoiceAdministrationNotFoundError", () =>
          m.accountingInvoiceNotFound({}, { locale })
        ),
        Match.tag("InvoiceCancellationError", ({ code }) =>
          getInvoiceCancellationErrorMessage(code, locale)
        ),
        Match.tag("ReservationAdministrationError", ({ reason }) =>
          getReservationCancellationErrorMessage(reason, locale)
        ),
        Match.orElse(() => undefined)
      ),
    revalidates: (
      { invoiceId },
      { reservationId }: InvoiceCancellationActionResult
    ) => [...invoicePaths(invoiceId), ...reservationPaths(reservationId)],
  },
  Effect.fn(function* (input, { locale }) {
    const result = yield* cancelInvoice(locale, input);
    const outcome: InvoiceCancellationActionResult = {
      outcome: result.outcome,
      correctiveDocumentNumber: result.cancellation.correctiveDocumentNumber,
      reservationId: result.reservation?.reservationId ?? null,
      reservationEmail: result.reservation?.email ?? null,
    };
    return outcome;
  })
);

const invoicePartialCreditInputSchema = Schema.toStandardSchemaV1(
  Schema.Struct({
    invoiceId: AdministrationInvoiceId,
    ...AdministrationInvoicePartialCreditInput.fields,
  }),
  { parseOptions: strict }
);

const creditInvoiceAction = defineAdministrationAction(
  {
    operation: "invoice-administration.credit",
    change: (input) =>
      administrationRpcChange("AdminInvoices.creditInvoice", input),
    failureCopy,
    schema: invoicePartialCreditInputSchema,
    fallback: m.accountingInvoiceCreditFailed,
    capabilities: Layer.empty,
    publicFailure: (cause, locale) =>
      Match.value(cause).pipe(
        Match.tag("InvoiceAdministrationNotFoundError", () =>
          m.accountingInvoiceNotFound({}, { locale })
        ),
        Match.tag("InvoiceCancellationError", ({ code }) =>
          getInvoiceCancellationErrorMessage(code, locale)
        ),
        Match.orElse(() => undefined)
      ),
    revalidates: ({ invoiceId }) => invoicePaths(invoiceId),
  },
  Effect.fn(function* (input, { locale }) {
    const result = yield* creditInvoice(locale, input);
    return {
      outcome: result.outcome,
      correctiveDocumentNumber: result.partialCredit.documentNumber,
      creditNoteId: result.partialCredit.id,
    };
  })
);

const archiveInvoiceAction = defineAdministrationAction(
  {
    operation: "invoice-administration.archive",
    change: (input) =>
      administrationRpcChange("AdminInvoices.archiveInvoice", input),
    failureCopy,
    schema: invoiceIdInputSchema,
    fallback: m.accountingInvoiceHideFailed,
    capabilities: Layer.empty,
    publicFailure: (cause, locale) =>
      Match.value(cause).pipe(
        Match.tag("InvoiceAdministrationNotFoundError", () =>
          m.accountingInvoiceNotFound({}, { locale })
        ),
        Match.tag("InvoiceArchiveError", ({ code }) =>
          getInvoiceArchiveErrorMessage(code, locale)
        ),
        Match.orElse(() => undefined)
      ),
    revalidates: ({ invoiceId }) => invoicePaths(invoiceId),
  },
  ({ invoiceId }, { locale }) => archiveInvoice(locale, invoiceId)
);

const markInvoicePaidAction = defineAdministrationAction(
  {
    operation: "invoice-administration.mark-paid",
    change: (input) =>
      administrationRpcChange("AdminInvoices.markInvoicePaid", input),
    failureCopy,
    schema: invoicePaymentInputSchema,
    fallback: m.accountingInvoiceMarkPaidFailed,
    capabilities: Layer.empty,
    publicFailure: (cause, locale) =>
      Match.value(cause).pipe(
        Match.tag("InvoiceAdministrationNotFoundError", () =>
          m.accountingInvoiceNotFound({}, { locale })
        ),
        Match.tag("InvoicePaymentError", ({ code }) =>
          getInvoicePaymentErrorMessage(code, locale)
        ),
        Match.orElse(() => undefined)
      ),
    revalidates: ({ invoiceId }) => invoicePaths(invoiceId),
  },
  (input, { locale }) => markInvoicePaid(locale, input)
);

export const createAdministrationInvoice: typeof createInvoiceAction = async (
  ...args: Parameters<typeof createInvoiceAction>
) => {
  "use server";
  return await createInvoiceAction(...args);
};

export const previewAdministrationInvoice: typeof previewInvoiceAction = async (
  ...args: Parameters<typeof previewInvoiceAction>
) => {
  "use server";
  return await previewInvoiceAction(...args);
};

export const searchAdministrationInvoiceCustomers: typeof searchCustomersAction =
  async (...args: Parameters<typeof searchCustomersAction>) => {
    "use server";
    return await searchCustomersAction(...args);
  };

export const retryAdministrationInvoice: typeof retryInvoiceAction = async (
  ...args: Parameters<typeof retryInvoiceAction>
) => {
  "use server";
  return await retryInvoiceAction(...args);
};

export const previewAdministrationInvoiceCancellation: typeof previewInvoiceCancellationAction =
  async (...args: Parameters<typeof previewInvoiceCancellationAction>) => {
    "use server";
    return await previewInvoiceCancellationAction(...args);
  };

export const cancelAdministrationInvoice: typeof cancelInvoiceAction = async (
  ...args: Parameters<typeof cancelInvoiceAction>
) => {
  "use server";
  return await cancelInvoiceAction(...args);
};

export const creditAdministrationInvoice: typeof creditInvoiceAction = async (
  ...args: Parameters<typeof creditInvoiceAction>
) => {
  "use server";
  return await creditInvoiceAction(...args);
};

export const archiveAdministrationInvoice: typeof archiveInvoiceAction = async (
  ...args: Parameters<typeof archiveInvoiceAction>
) => {
  "use server";
  return await archiveInvoiceAction(...args);
};

export const markAdministrationInvoicePaid: typeof markInvoicePaidAction =
  async (...args: Parameters<typeof markInvoicePaidAction>) => {
    "use server";
    return await markInvoicePaidAction(...args);
  };
