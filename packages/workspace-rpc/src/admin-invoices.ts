import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { administrationSources } from "@deskohub/workspace-admin-api/administration-source";
import { administrationCalendarDate } from "@deskohub/workspace-admin-api/calendar-date";
import { AdministrationCustomerSearchQuery } from "@deskohub/workspace-admin-api/customers";
import {
  AdministrationCorrectiveDocumentId,
  AdministrationDotyposCustomerId,
  AdministrationInvoiceId,
  AdministrationWorkspaceReservationId,
} from "@deskohub/workspace-admin-api/identifiers";
import {
  AdministrationCreatedInvoice,
  AdministrationInvoiceArchiveResult,
  AdministrationInvoiceCancellation,
  AdministrationInvoiceCancellationInput,
  AdministrationInvoiceCancellationPlan,
  AdministrationInvoiceCancellationResult,
  AdministrationInvoiceCreateInput,
  AdministrationInvoiceCreationDefaults,
  AdministrationInvoiceDelivery,
  AdministrationInvoiceLine,
  AdministrationInvoiceNotices,
  AdministrationInvoicePartialCredit,
  AdministrationInvoicePartialCreditInput,
  AdministrationInvoicePartialCreditResult,
  AdministrationInvoicePaymentInput,
  AdministrationInvoicePaymentResult,
  AdministrationInvoicePaymentStatus,
  AdministrationInvoiceReservationCancellation,
  AdministrationInvoiceRetryResult,
  AdministrationInvoiceSort,
  administrationInvoiceFilters,
} from "@deskohub/workspace-admin-api/invoices";
import { AdministrationPassProduct } from "@deskohub/workspace-admin-api/passes";
import {
  AdministrationReservationFamily,
  AdministrationReservationPaymentFacts,
  AdministrationReservationSortDirection,
} from "@deskohub/workspace-admin-api/reservations";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AdminCustomerView, AdminReservationProduct } from "./admin-customers";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireAdministrator } from "./caller";

type AdministrationHref =
  | "/admin"
  | `/admin/${string}`
  | `/admin?${string}`
  | `/admin#${string}`;

const isAdministrationHref = (path: string): path is AdministrationHref =>
  /^\/admin(?:$|[/?#])/.test(path);

/** An administration path without a locale prefix. */
const AdministrationHref = Schema.String.pipe(
  Schema.refine(isAdministrationHref)
);

export const AdminInvoiceRequest = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
});

/** The Admin UI's list filters, order and page; it never lists hidden invoices. */
export const AdminInvoiceListRequest = Schema.Struct({
  ...administrationInvoiceFilters,
  sort: Schema.optional(AdministrationInvoiceSort),
  direction: Schema.optional(AdministrationReservationSortDirection),
  page: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))
  ),
  /** Only this many of the newest matches, for a record's own page. */
  newest: Schema.optional(
    Schema.Number.check(
      Schema.isInt(),
      Schema.isBetween({ minimum: 1, maximum: 24 })
    )
  ),
});

export const AdminInvoiceCancellation = Schema.Struct({
  ...AdministrationInvoiceCancellation.fields,
  correctiveDocumentPdfUrl: AdministrationHref,
});

export const AdminInvoicePartialCredit = Schema.Struct({
  ...AdministrationInvoicePartialCredit.fields,
  pdfUrl: AdministrationHref,
});

export const AdminInvoicePartialCreditPdfRequest = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  creditNoteId: AdministrationCorrectiveDocumentId,
});

export const AdminInvoicePartialCreditRequest = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  ...AdministrationInvoicePartialCreditInput.fields,
});

export const AdminInvoicePartialCreditResult = Schema.Struct({
  ...AdministrationInvoicePartialCreditResult.fields,
  partialCredit: AdminInvoicePartialCredit,
});

/** The pass product named; absent from backends that predate it. */
const passProduct = Schema.optionalKey(
  Schema.NullOr(AdministrationPassProduct)
);

export const AdminInvoiceCancellationPlan = Schema.Struct({
  ...AdministrationInvoiceCancellationPlan.fields,
  passStaysActive: passProduct,
});

/** A readable invoice as the Admin UI lists it. */
export const AdminInvoiceListItem = Schema.Struct({
  id: AdministrationInvoiceId,
  invoiceNumber: Schema.String,
  issuedAt: Schema.String,
  customerId: AdministrationDotyposCustomerId,
  customerName: Schema.String,
  reservationId: Schema.NullOr(AdministrationWorkspaceReservationId),
  total: Schema.String,
  currency: Schema.String,
  paymentStatus: AdministrationInvoicePaymentStatus,
  source: Schema.Literals([
    "pass-purchase",
    "reservation-request",
    "post-order-link",
    ...administrationSources,
    "legacy",
  ]),
  passProduct,
  actor: Schema.NullOr(Schema.String),
  delivery: AdministrationInvoiceDelivery,
  needsAttention: Schema.Boolean,
  cancellation: Schema.NullOr(AdminInvoiceCancellation),
  partialCredits: Schema.optionalKey(Schema.Array(AdminInvoicePartialCredit)),
  creditedAmount: Schema.optionalKey(Schema.String),
  remainingAmount: Schema.optionalKey(Schema.String),
  archivedAt: Schema.NullOr(Schema.String),
  replacesInvoiceId: Schema.NullOr(AdministrationInvoiceId),
  replacedByInvoiceId: Schema.NullOr(AdministrationInvoiceId),
});

/** A list row with the issuing administrator's profile name. */
export const AdminInvoiceTableItem = Schema.Struct({
  ...AdminInvoiceListItem.fields,
  actorName: Schema.NullOr(Schema.String),
});

/** An invoice whose document could not be read, listed from its plain columns. */
export const AdminUnreadableInvoice = Schema.Struct({
  documentUnavailable: Schema.Literal(true),
  id: AdministrationInvoiceId,
  invoiceNumber: Schema.String,
  issuedAt: Schema.String,
  cancelledAt: Schema.NullOr(Schema.String),
  archivedAt: Schema.NullOr(Schema.String),
  replacesInvoiceId: Schema.NullOr(AdministrationInvoiceId),
  replacedByInvoiceId: Schema.NullOr(AdministrationInvoiceId),
});

export const AdminInvoicePage = Schema.Struct({
  items: Schema.Array(
    Schema.Union([AdminInvoiceTableItem, AdminUnreadableInvoice])
  ),
  total: Schema.Number,
  page: Schema.Number,
  pageSize: Schema.Number,
  pageCount: Schema.Number,
  /**
   * The list is narrowed by every filter asked for. Absent from a backend
   * that predates filters and answers with every invoice.
   */
  filtersApplied: Schema.optionalKey(Schema.Boolean),
});

export const InvoiceBuyerAddress = Schema.Struct({
  line1: Schema.String,
  line2: Schema.optional(Schema.String),
  city: Schema.String,
  postalCode: Schema.String,
  country: Schema.String,
});

export const AdminInvoiceBuyer = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("person"),
    legalName: Schema.String,
    address: InvoiceBuyerAddress,
  }),
  Schema.Struct({
    kind: Schema.Literal("business"),
    legalName: Schema.String,
    companyId: Schema.String,
    vatId: Schema.optional(Schema.String),
    address: InvoiceBuyerAddress,
  }),
]);

const VariableSymbol = Schema.String.check(Schema.isPattern(/^\d{1,10}$/));

/** What an issued invoice tells its buyer about payment. */
export const AdminInvoiceSettlement = Schema.Union([
  Schema.TaggedStruct("Paid", {
    paidOn: Schema.NullOr(administrationCalendarDate),
    variableSymbol: Schema.NullOr(VariableSymbol),
  }),
  Schema.TaggedStruct("PaymentRequested", {
    dueDate: administrationCalendarDate,
    variableSymbol: VariableSymbol,
  }),
  Schema.TaggedStruct("NothingDue", {
    statedDueDate: Schema.NullOr(administrationCalendarDate),
  }),
]);

export const AdminInvoiceDetail = Schema.Struct({
  ...AdminInvoiceListItem.fields,
  cancellationPlan: Schema.NullOr(AdminInvoiceCancellationPlan),
  locale: Schema.Literals(supportedLocales),
  serviceDate: Schema.NullOr(Schema.String),
  dueDate: Schema.NullOr(Schema.String),
  paidOn: Schema.NullOr(Schema.String),
  variableSymbol: Schema.NullOr(Schema.String),
  lines: Schema.Array(AdministrationInvoiceLine),
  buyer: AdminInvoiceBuyer,
  pdfUrl: AdministrationHref,
  settlement: AdminInvoiceSettlement,
});

/** The invoice number a breadcrumb names; null for an unknown invoice. */
export const AdminInvoiceBreadcrumb = Schema.Struct({
  invoiceNumber: Schema.NullOr(Schema.String),
});

/** A rendered PDF and the name it downloads under. */
export const AdminInvoicePdf = Schema.Struct({
  fileName: Schema.String,
  bytes: Schema.Uint8Array,
});

export const AdminInvoicePreviewRequest = Schema.Struct({
  previewId: Schema.String.check(Schema.isUUID()).pipe(
    Schema.brand("InvoicePreviewId")
  ),
});

/** A retried delivery, and the reservation whose detail shows the invoice. */
export const AdminInvoiceRetryResult = Schema.Struct({
  ...AdministrationInvoiceRetryResult.fields,
  notices: Schema.NullOr(AdministrationInvoiceNotices),
  reservationId: Schema.NullOr(AdministrationWorkspaceReservationId),
});

/** The reservation cancelled with the invoice, as its confirmation names it. */
export const AdminInvoiceCancelledReservation = Schema.Struct({
  reservationId: AdministrationWorkspaceReservationId,
  type: AdministrationReservationFamily,
  product: AdminReservationProduct,
  date: Schema.NullOr(Schema.String),
  startsAt: Schema.NullOr(Schema.String),
  endsAt: Schema.NullOr(Schema.String),
  /** What the reservation's own page shows of it; absent from an older backend. */
  customer: Schema.optionalKey(Schema.NullOr(AdminCustomerView)),
  paymentFacts: Schema.optionalKey(
    Schema.NullOr(AdministrationReservationPaymentFacts)
  ),
});

/**
 * What the cancel confirmation shows: the warnings for a live invoice, and
 * the reservation cancelled with it; or that it was cancelled meanwhile.
 */
export const AdminInvoiceCancellationPreview = Schema.Union([
  Schema.Struct({ state: Schema.Literal("cancelled") }),
  Schema.Struct({
    state: Schema.Literal("live"),
    invoiceNumber: Schema.String,
    customerNotice: AdminInvoiceCancellationPlan.fields.customerNotice,
    reservation: Schema.NullOr(AdminInvoiceCancelledReservation),
    passStaysActive: passProduct,
    total: Schema.optionalKey(Schema.String),
    currency: Schema.optionalKey(Schema.String),
    creditedAmount: Schema.optionalKey(Schema.String),
    remainingAmount: Schema.optionalKey(Schema.String),
    partialCreditAllowed: Schema.optionalKey(Schema.Boolean),
    suggestedCreditAmount: Schema.optionalKey(Schema.NullOr(Schema.String)),
    invoiceIssuedOn: Schema.optionalKey(administrationCalendarDate),
  }),
]);

export const AdminInvoiceCancellationRequest = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  ...AdministrationInvoiceCancellationInput.fields,
});

export const AdminInvoiceCancellationResult = Schema.Struct({
  ...AdministrationInvoiceCancellationResult.fields,
  cancellation: AdminInvoiceCancellation,
  reservation: Schema.NullOr(AdministrationInvoiceReservationCancellation),
});

const prefillContact = {
  email: Schema.String,
  phone: Schema.optional(Schema.String),
  address: Schema.Struct({
    line1: Schema.String,
    line2: Schema.optional(Schema.String),
    city: Schema.String,
    postalCode: Schema.String,
    country: Schema.String,
  }),
};

/**
 * The billing details a Dotypos customer prefills, as Dotypos holds them: a
 * field the customer never filled is empty, and the form asks for it.
 */
export const AdminInvoicePrefillDetails = Schema.Union([
  Schema.Struct({
    ...prefillContact,
    kind: Schema.Literal("person"),
    firstName: Schema.String,
    lastName: Schema.String,
  }),
  Schema.Struct({
    ...prefillContact,
    kind: Schema.Literal("business"),
    companyName: Schema.String,
    companyId: Schema.String,
    vatId: Schema.optional(Schema.String),
    firstName: Schema.optional(Schema.String),
    lastName: Schema.optional(Schema.String),
  }),
]);

/** A customer an invoice can be issued to, with the details it prefills. */
export const AdminInvoiceCustomer = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  hasName: Schema.Boolean,
  lifecycle: Schema.Literals(["active", "expired", "deleted"]),
  email: Schema.NullOr(Schema.String),
  details: AdminInvoicePrefillDetails,
});

/** The invoice records, Dotypos or a PDF renderer couldn't serve the call. */
export class AdminInvoicesUnavailable extends Schema.TaggedError<AdminInvoicesUnavailable>()(
  "AdminInvoicesUnavailable",
  {}
) {}

/** No invoice (or kept preview) the Admin UI may read has this identifier. */
export class AdminInvoiceNotFound extends Schema.TaggedError<AdminInvoiceNotFound>()(
  "AdminInvoiceNotFound",
  {}
) {}

/** The new invoice's customer can't be invoiced as given. */
export class AdminInvoiceCustomerRejected extends Schema.TaggedError<AdminInvoiceCustomerRejected>()(
  "AdminInvoiceCustomerRejected",
  {
    reason: Schema.Literals([
      "billing-details-invalid",
      "currency-not-payable",
      "customer-deleted",
      "customer-email-ambiguous",
      "customer-id-invalid",
      "customer-id-missing",
      "invoice-id-reused",
    ]),
    message: Schema.String,
  }
) {}

/** Another creation of the same invoice hasn't finished. */
export class AdminInvoiceCreationInProgress extends Schema.TaggedError<AdminInvoiceCreationInProgress>()(
  "AdminInvoiceCreationInProgress",
  {}
) {}

/**
 * The provider accepted the invoice's email before, with other content, so it
 * refused to send the retry. The recipient most likely has the earlier one.
 */
export class AdminInvoiceEmailAlreadyAccepted extends Schema.TaggedError<AdminInvoiceEmailAlreadyAccepted>()(
  "AdminInvoiceEmailAlreadyAccepted",
  { message: Schema.String }
) {}

/** The invoice can't be cancelled as confirmed. */
export class AdminInvoiceCancellationRejected extends Schema.TaggedError<AdminInvoiceCancellationRejected>()(
  "AdminInvoiceCancellationRejected",
  {
    code: Schema.Literals([
      "not_found",
      "already_cancelled",
      "invalid_credit_amount",
      "event_date_in_future",
      "event_date_before_invoice",
      "reservation_confirmation_required",
      "reservation_cancellation_in_progress",
      "confirmation_stale",
      "document_unavailable",
      "persistence_failed",
    ]),
    message: Schema.String,
  }
) {}

/** The reservation the invoice bills couldn't be cancelled with it. */
export class AdminInvoiceReservationCancellationRejected extends Schema.TaggedError<AdminInvoiceReservationCancellationRejected>()(
  "AdminInvoiceReservationCancellationRejected",
  {
    code: Schema.Literals([
      "not_found",
      "not_cancellable",
      "cancellation_failed",
    ]),
    reason: Schema.Literals([
      "not_found",
      "delivery_in_progress",
      "confirmation_in_progress",
      "late_payment_recovery_in_progress",
      "invalid_state",
      "cancelled_in_dotypos",
      "pending_payment",
      "changed",
      "reservation_unavailable",
      "details_unavailable",
      "claim_failed",
      "dotypos_failed",
      "record_failed",
      "invoice_unavailable",
      "confirmation_stale",
    ]),
    message: Schema.String,
  }
) {}

/** The partial credit note could not be issued as requested. */
export class AdminInvoicePartialCreditRejected extends Schema.TaggedError<AdminInvoicePartialCreditRejected>()(
  "AdminInvoicePartialCreditRejected",
  {
    code: Schema.Literals([
      "not_found",
      "already_cancelled",
      "invalid_credit_amount",
      "event_date_in_future",
      "event_date_before_invoice",
      "confirmation_stale",
      "document_unavailable",
      "persistence_failed",
    ]),
    message: Schema.String,
  }
) {}

/** Only a cancelled invoice can be hidden. */
export class AdminInvoiceArchiveRejected extends Schema.TaggedError<AdminInvoiceArchiveRejected>()(
  "AdminInvoiceArchiveRejected",
  {
    code: Schema.Literals(["not_found", "not_cancelled"]),
    message: Schema.String,
  }
) {}

export const AdminInvoicePaymentRequest = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  ...AdministrationInvoicePaymentInput.fields,
});

/** The invoice can't be marked as paid on the given date. */
export class AdminInvoicePaymentRejected extends Schema.TaggedError<AdminInvoicePaymentRejected>()(
  "AdminInvoicePaymentRejected",
  {
    code: Schema.Literals([
      "not_found",
      "cancelled",
      "already_paid",
      "payment_not_requested",
      "payment_date_in_future",
    ]),
    message: Schema.String,
  }
) {}

/**
 * Invoice administration as the Admin UI reads and changes it: the list,
 * an invoice and its documents, kept previews, manual creation, delivery
 * retries, cancellation, hiding and payments. Every call needs a current
 * administrator grant, and the caller's channel is the provenance recorded.
 */
export class AdminInvoicesRpcs extends RpcGroup.make(
  Rpc.make("AdminInvoices.listInvoices", {
    payload: AdminInvoiceListRequest,
    success: AdminInvoicePage,
    error: AdminInvoicesUnavailable,
  }),
  Rpc.make("AdminInvoices.getInvoice", {
    payload: AdminInvoiceRequest,
    success: AdminInvoiceDetail,
    error: Schema.Union([AdminInvoiceNotFound, AdminInvoicesUnavailable]),
  }),
  Rpc.make("AdminInvoices.getInvoiceBreadcrumb", {
    payload: AdminInvoiceRequest,
    success: AdminInvoiceBreadcrumb,
    error: AdminInvoicesUnavailable,
  }),
  Rpc.make("AdminInvoices.getInvoicePdf", {
    payload: AdminInvoiceRequest,
    success: AdminInvoicePdf,
    error: Schema.Union([AdminInvoiceNotFound, AdminInvoicesUnavailable]),
  }),
  Rpc.make("AdminInvoices.getInvoiceCorrectiveDocumentPdf", {
    payload: AdminInvoiceRequest,
    success: AdminInvoicePdf,
    error: Schema.Union([AdminInvoiceNotFound, AdminInvoicesUnavailable]),
  }),
  Rpc.make("AdminInvoices.getInvoicePartialCreditPdf", {
    payload: AdminInvoicePartialCreditPdfRequest,
    success: AdminInvoicePdf,
    error: Schema.Union([AdminInvoiceNotFound, AdminInvoicesUnavailable]),
  }),
  Rpc.make("AdminInvoices.creditInvoice", {
    payload: AdminInvoicePartialCreditRequest,
    success: Mutation(AdminInvoicePartialCreditResult),
    error: Schema.Union([
      AdminInvoiceNotFound,
      AdminInvoicePartialCreditRejected,
      AdminInvoicesUnavailable,
    ]),
  }),
  Rpc.make("AdminInvoices.getInvoicePreviewPdf", {
    payload: AdminInvoicePreviewRequest,
    success: AdminInvoicePdf,
    error: Schema.Union([AdminInvoiceNotFound, AdminInvoicesUnavailable]),
  }),
  Rpc.make("AdminInvoices.getInvoiceCreationDefaults", {
    success: AdministrationInvoiceCreationDefaults,
    error: AdminInvoicesUnavailable,
  }),
  Rpc.make("AdminInvoices.previewInvoice", {
    payload: AdministrationInvoiceCreateInput,
    success: Schema.Uint8Array,
    error: Schema.Union([
      AdminInvoiceCustomerRejected,
      AdminInvoicesUnavailable,
    ]),
  }),
  Rpc.make("AdminInvoices.createInvoice", {
    payload: AdministrationInvoiceCreateInput,
    success: Mutation(AdministrationCreatedInvoice),
    error: Schema.Union([
      AdminInvoiceCustomerRejected,
      AdminInvoiceCreationInProgress,
      AdminInvoicesUnavailable,
    ]),
  }),
  Rpc.make("AdminInvoices.searchInvoiceCustomers", {
    payload: AdministrationCustomerSearchQuery,
    success: Schema.Array(AdminInvoiceCustomer),
    error: AdminInvoicesUnavailable,
  }),
  Rpc.make("AdminInvoices.resendInvoice", {
    payload: AdminInvoiceRequest,
    success: Mutation(AdminInvoiceRetryResult),
    error: Schema.Union([
      AdminInvoiceNotFound,
      AdminInvoiceEmailAlreadyAccepted,
      AdminInvoicesUnavailable,
    ]),
  }),
  Rpc.make("AdminInvoices.previewInvoiceCancellation", {
    payload: AdminInvoiceRequest,
    success: AdminInvoiceCancellationPreview,
    error: Schema.Union([
      AdminInvoiceNotFound,
      AdminInvoiceCancellationRejected,
      AdminInvoicesUnavailable,
    ]),
  }),
  Rpc.make("AdminInvoices.cancelInvoice", {
    payload: AdminInvoiceCancellationRequest,
    success: Mutation(AdminInvoiceCancellationResult),
    error: Schema.Union([
      AdminInvoiceNotFound,
      AdminInvoiceCancellationRejected,
      AdminInvoiceReservationCancellationRejected,
      AdminInvoicesUnavailable,
    ]),
  }),
  Rpc.make("AdminInvoices.archiveInvoice", {
    payload: AdminInvoiceRequest,
    success: Mutation(AdministrationInvoiceArchiveResult),
    error: Schema.Union([
      AdminInvoiceNotFound,
      AdminInvoiceArchiveRejected,
      AdminInvoicesUnavailable,
    ]),
  }),
  Rpc.make("AdminInvoices.markInvoicePaid", {
    payload: AdminInvoicePaymentRequest,
    success: Mutation(AdministrationInvoicePaymentResult),
    error: Schema.Union([
      AdminInvoiceNotFound,
      AdminInvoicePaymentRejected,
      AdminInvoicesUnavailable,
    ]),
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
