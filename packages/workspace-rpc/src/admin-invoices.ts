import { supportedLocales } from "@deskohub/i18n/locale-registry";
import { administrationSources } from "@deskohub/workspace-admin-api/administration-source";
import { Temporal } from "@js-temporal/polyfill";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import {
  AdminCustomerSearchQuery,
  AdminReservationProduct,
} from "./admin-customers";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireAdministrator } from "./caller";

// The administration API's index reaches i18n routing, so the invoice
// schemas it declares are restated here under the same brands and checks.
const AdministrationInvoiceId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("AdministrationInvoiceId")
);
const AdministrationDotyposCustomerId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposCustomerId")
);
const AdministrationWorkspaceReservationId = Schema.NonEmptyString.pipe(
  Schema.brand("WorkspaceReservationId")
);

const isCalendarDate = (value: string) => {
  try {
    return Temporal.PlainDate.from(value).toString() === value;
  } catch {
    return false;
  }
};

/** A Workspace calendar date, `YYYY-MM-DD`. */
const CalendarDate = Schema.String.check(
  Schema.makeFilter(isCalendarDate, {
    description: "A calendar date in YYYY-MM-DD format.",
  })
);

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

const invoiceText = (maximumLength: number) =>
  Schema.Trim.check(Schema.isNonEmpty(), Schema.isMaxLength(maximumLength));

const CurrencyCode = Schema.String.check(Schema.isPattern(/^[A-Z]{3}$/));

export const AdminInvoiceCustomerAddress = Schema.Struct({
  line1: invoiceText(180),
  line2: Schema.optional(invoiceText(180)),
  city: invoiceText(255),
  postalCode: invoiceText(20),
  country: Schema.Trim.check(Schema.isPattern(/^[A-Z]{2}$/)),
});

const customerContact = {
  email: Schema.Trim.check(
    Schema.isNonEmpty(),
    Schema.isMaxLength(255),
    Schema.isPattern(/^[^\s@]+@[^\s@]+\.[^\s@]+$/)
  ),
  phone: Schema.optional(invoiceText(20)),
  address: AdminInvoiceCustomerAddress,
};

/** The billing details an invoice is issued to. */
export const AdminInvoiceCustomerDetails = Schema.Union([
  Schema.Struct({
    ...customerContact,
    kind: Schema.Literal("person"),
    firstName: invoiceText(100),
    lastName: invoiceText(100),
  }),
  Schema.Struct({
    ...customerContact,
    kind: Schema.Literal("business"),
    companyName: invoiceText(180),
    companyId: invoiceText(255),
    vatId: Schema.optional(invoiceText(255)),
    firstName: Schema.optional(invoiceText(100)),
    lastName: Schema.optional(invoiceText(100)),
  }),
]);

/** A new manual invoice, as the administration API takes it. */
export const AdminInvoiceCreateInput = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  customer: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("existing"),
      customerId: AdministrationDotyposCustomerId,
      details: AdminInvoiceCustomerDetails,
    }),
    Schema.Struct({
      kind: Schema.Literal("new"),
      details: AdminInvoiceCustomerDetails,
    }),
  ]),
  locale: Schema.Literals(supportedLocales),
  serviceDate: CalendarDate,
  payment: Schema.Union([
    Schema.Struct({ status: Schema.Literal("due"), date: CalendarDate }),
    Schema.Struct({ status: Schema.Literal("paid"), date: CalendarDate }),
  ]),
  currency: CurrencyCode,
  variableSymbol: Schema.optional(
    Schema.Trim.check(Schema.isPattern(/^\d{1,10}$/))
  ),
  lines: Schema.Array(
    Schema.Struct({
      description: invoiceText(1000),
      price: Schema.Trim.check(Schema.isPattern(/^[+-]?\d+(?:\.\d+)?$/)),
    })
  ).check(Schema.isMinLength(1)),
});

export const AdminInvoiceRequest = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
});

/** The Admin UI's list order and page; it never lists hidden invoices. */
export const AdminInvoiceListRequest = Schema.Struct({
  sort: Schema.optional(
    Schema.Literals([
      "invoiceNumber",
      "issuedAt",
      "customer",
      "total",
      "paymentStatus",
      "source",
      "delivery",
    ])
  ),
  direction: Schema.optional(Schema.Literals(["asc", "desc"])),
  page: Schema.optional(
    Schema.Number.check(Schema.isInt(), Schema.isGreaterThanOrEqualTo(1))
  ),
});

const DeliveryStatus = Schema.Literals([
  "missing",
  "processing",
  "accepted",
  "failed",
]);

const NoticeStatus = Schema.Literals([
  "not_owed",
  "processing",
  "accepted",
  "failed",
]);

export const AdminInvoiceNotices = Schema.Struct({
  customer: NoticeStatus,
  internal: NoticeStatus,
  needsAttention: Schema.Boolean,
});

const AdministrationSource = Schema.Literals(administrationSources);

export const AdminInvoiceCancellation = Schema.Struct({
  cancelledAt: Schema.String,
  cause: Schema.Literals(["invoice_cancellation", "reservation_cancellation"]),
  source: AdministrationSource,
  /** The administrator's login email when they cancelled. */
  actor: Schema.String,
  correctiveDocumentNumber: Schema.String,
  correctiveDocumentIssuedAt: Schema.String,
  correctiveDocumentPdfUrl: AdministrationHref,
  notices: AdminInvoiceNotices,
});

/** The pass product named; absent from backends that predate it. */
const passProduct = Schema.optionalKey(
  Schema.NullOr(Schema.Literals(["entry-pack", "unlimited"]))
);

export const AdminInvoiceCancellationPlan = Schema.Struct({
  customerNotice: Schema.Literals(["owed", "not_owed"]),
  reservation: Schema.Literals([
    "none",
    "cancels_reservation",
    "already_cancelled",
    "cancellation_in_progress",
  ]),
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
  paymentStatus: Schema.Literals(["paid", "issued", "due", "overdue"]),
  source: Schema.Literals([
    "pass-purchase",
    "reservation-request",
    "post-order-link",
    ...administrationSources,
    "legacy",
  ]),
  passProduct,
  actor: Schema.NullOr(Schema.String),
  delivery: Schema.Struct({
    customer: DeliveryStatus,
    internal: DeliveryStatus,
  }),
  needsAttention: Schema.Boolean,
  cancellation: Schema.NullOr(AdminInvoiceCancellation),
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
    paidOn: Schema.NullOr(CalendarDate),
    variableSymbol: Schema.NullOr(VariableSymbol),
  }),
  Schema.TaggedStruct("PaymentRequested", {
    dueDate: CalendarDate,
    variableSymbol: VariableSymbol,
  }),
  Schema.TaggedStruct("NothingDue", {
    statedDueDate: Schema.NullOr(CalendarDate),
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
  lines: Schema.Array(
    Schema.Struct({ description: Schema.String, price: Schema.String })
  ),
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

export const AdminInvoiceCreationDefaults = Schema.Struct({
  currencies: Schema.Array(
    Schema.Struct({
      code: CurrencyCode,
      exponent: Schema.Number,
      name: Schema.String,
    })
  ),
  defaultCurrency: CurrencyCode,
  defaultServiceDate: CalendarDate,
  defaultDueDate: CalendarDate,
  suggestedVariableSymbol: Schema.String,
});

export const AdminInvoiceCreateResult = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  invoiceNumber: Schema.String,
  changed: Schema.Boolean,
  needsAttention: Schema.Boolean,
});

/** A retried delivery, and the reservation whose detail shows the invoice. */
export const AdminInvoiceRetryResult = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  changed: Schema.Boolean,
  needsAttention: Schema.Boolean,
  notices: Schema.NullOr(AdminInvoiceNotices),
  reservationId: Schema.NullOr(AdministrationWorkspaceReservationId),
});

/** The reservation cancelled with the invoice, as its confirmation names it. */
export const AdminInvoiceCancelledReservation = Schema.Struct({
  reservationId: AdministrationWorkspaceReservationId,
  type: Schema.Literals(["cowork", "meeting-room", "office", "table"]),
  product: AdminReservationProduct,
  date: Schema.NullOr(Schema.String),
  startsAt: Schema.NullOr(Schema.String),
  endsAt: Schema.NullOr(Schema.String),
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
  }),
]);

export const AdminInvoiceCancellationRequest = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  confirmedCustomerNotice: Schema.Boolean,
  reservation: Schema.optionalKey(
    Schema.Struct({ sendCancellationEmail: Schema.Boolean })
  ),
});

export const AdminInvoiceCancellationResult = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  outcome: Schema.Literals(["cancelled", "already_cancelled"]),
  cancellation: AdminInvoiceCancellation,
  reservation: Schema.NullOr(
    Schema.Struct({
      reservationId: AdministrationWorkspaceReservationId,
      outcome: Schema.Literals(["cancelled", "already_cancelled"]),
      email: Schema.Literals(["not_requested", "sent", "failed"]),
    })
  ),
});

export const AdminInvoiceArchiveResult = Schema.Struct({
  invoiceId: AdministrationInvoiceId,
  archivedAt: Schema.String,
  changed: Schema.Boolean,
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

/** Only a cancelled invoice can be hidden. */
export class AdminInvoiceArchiveRejected extends Schema.TaggedError<AdminInvoiceArchiveRejected>()(
  "AdminInvoiceArchiveRejected",
  {
    code: Schema.Literals(["not_found", "not_cancelled"]),
    message: Schema.String,
  }
) {}

/**
 * Invoice administration as the Admin UI reads and changes it: the list,
 * an invoice and its documents, kept previews, manual creation, delivery
 * retries, cancellation and hiding. Every call needs a current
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
  Rpc.make("AdminInvoices.getInvoicePreviewPdf", {
    payload: AdminInvoicePreviewRequest,
    success: AdminInvoicePdf,
    error: Schema.Union([AdminInvoiceNotFound, AdminInvoicesUnavailable]),
  }),
  Rpc.make("AdminInvoices.getInvoiceCreationDefaults", {
    success: AdminInvoiceCreationDefaults,
    error: AdminInvoicesUnavailable,
  }),
  Rpc.make("AdminInvoices.previewInvoice", {
    payload: AdminInvoiceCreateInput,
    success: Schema.Uint8Array,
    error: Schema.Union([
      AdminInvoiceCustomerRejected,
      AdminInvoicesUnavailable,
    ]),
  }),
  Rpc.make("AdminInvoices.createInvoice", {
    payload: AdminInvoiceCreateInput,
    success: Mutation(AdminInvoiceCreateResult),
    error: Schema.Union([
      AdminInvoiceCustomerRejected,
      AdminInvoiceCreationInProgress,
      AdminInvoicesUnavailable,
    ]),
  }),
  Rpc.make("AdminInvoices.searchInvoiceCustomers", {
    payload: AdminCustomerSearchQuery,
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
    success: Mutation(AdminInvoiceArchiveResult),
    error: Schema.Union([
      AdminInvoiceNotFound,
      AdminInvoiceArchiveRejected,
      AdminInvoicesUnavailable,
    ]),
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
