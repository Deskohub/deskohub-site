import { Temporal } from "@js-temporal/polyfill";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext, RequireAdministrator } from "./caller";

// The administration API's index reaches i18n routing, so the identifiers
// it brands are restated here under the same brands.
const AdministrationDotyposCustomerId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposCustomerId")
);
const AdministrationDotyposDiscountGroupId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposDiscountGroupId")
);
const AdministrationDotyposReservationId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposReservationId")
);
const AdministrationNexiOrderId = Schema.NonEmptyString.pipe(
  Schema.brand("NexiOrderId")
);
const AdministrationPaymentAttemptId = Schema.NonEmptyString.pipe(
  Schema.brand("PaymentAttemptId")
);
const AdministrationWorkspaceReservationId = Schema.NonEmptyString.pipe(
  Schema.brand("WorkspaceReservationId")
);

const AdministrationMoney = Schema.Struct({
  value: Schema.Number,
  exponent: Schema.Number,
  currency: Schema.String,
});

const AdministrationReservationFamily = Schema.Literals([
  "cowork",
  "meeting-room",
  "office",
  "table",
]);

const AdministrationReservationSortDirection = Schema.Literals(["asc", "desc"]);

const AdministrationReservationStatusGroup = Schema.Literals([
  "attention",
  "in_progress",
  "complete",
  "cancelled",
]);

const AdministrationCustomerMarketingConsent = Schema.Struct({
  documentHash: Schema.String,
  locale: Schema.String,
  grantedAt: Schema.String,
  withdrawnAt: Schema.NullOr(Schema.String),
});

export const AdminCustomerSearchQuery = Schema.Struct({
  query: Schema.Trim.check(
    Schema.isMinLength(2),
    Schema.isMaxLength(100),
    Schema.isPattern(/^[^|;]+$/)
  ),
});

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

const PositiveInt = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(1)
);

const CustomerLifecycle = Schema.Literals(["active", "expired", "deleted"]);

/** Whether the customer currently agrees to marketing email. */
export const AdminMarketingConsentStatus = Schema.Literals([
  "absent",
  "active",
  "withdrawn",
]);

const CoworkTier = Schema.Literals([
  "basic",
  "plus",
  "profi",
  "open-space",
  "reserved-desk",
]);

/** The booked product, which the Admin UI names in the operator's language. */
export const AdminReservationProduct = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("cowork"), tier: CoworkTier }),
  Schema.Struct({ kind: Schema.Literal("meeting-room") }),
  Schema.Struct({ kind: Schema.Literal("office") }),
  Schema.Struct({ kind: Schema.Literal("table") }),
]);

/** A Dotypos customer as administration shows it, named when it was read. */
export const AdminCustomerView = Schema.Struct({
  id: AdministrationDotyposCustomerId,
  displayName: Schema.String,
  hasName: Schema.Boolean,
  lifecycle: CustomerLifecycle,
  email: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
});

/** A customer's profile: as administration shows it, with its discount group. */
export const AdminCustomerProfileView = Schema.Struct({
  ...AdminCustomerView.fields,
  discountGroupId: Schema.NullOr(AdministrationDotyposDiscountGroupId),
});

export const AdminCustomerSummary = Schema.Struct({
  customer: Schema.NullOr(AdminCustomerView),
  customerId: AdministrationDotyposCustomerId,
  marketingConsent: AdminMarketingConsentStatus,
  reservationCount: Schema.Number,
  lastActivityAt: Schema.String,
});

const customerListCriteria = {
  direction: Schema.optionalKey(AdministrationReservationSortDirection),
  from: Schema.optionalKey(CalendarDate),
  to: Schema.optionalKey(CalendarDate),
  marketingConsent: Schema.optionalKey(AdminMarketingConsentStatus),
  sort: Schema.optionalKey(Schema.Literals(["activity", "reservations"])),
};

export const AdminCustomerListRequest = Schema.Struct({
  ...customerListCriteria,
  page: Schema.optionalKey(PositiveInt),
});

/** The list's filters and order, without pages. */
export const AdminCustomerExportRequest = Schema.Struct(customerListCriteria);

export const AdminCustomerPage = Schema.Struct({
  dateFilterUnavailable: Schema.Boolean,
  items: Schema.Array(AdminCustomerSummary),
  page: Schema.Number,
  pageCount: Schema.Number,
  total: Schema.Number,
});

export const AdminCustomerSearchResult = Schema.Struct({
  kind: Schema.Literals(["matched", "not-found", "ambiguous"]),
  customers: Schema.Array(AdminCustomerView),
});

/** A findable customer, or none: deleted, expired, or unknown to Dotypos. */
export const AdminCustomerLookup = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("found"),
    customer: AdminCustomerProfileView,
  }),
  Schema.Struct({ kind: Schema.Literal("absent") }),
]);

export const AdminCustomerRequest = Schema.Struct({
  customerId: AdministrationDotyposCustomerId,
});

export const AdminCustomerReservationsRequest = Schema.Struct({
  customerId: AdministrationDotyposCustomerId,
  page: Schema.optionalKey(PositiveInt),
});

/** A payment attempt as the Admin UI shows it. */
export const AdminPaymentAttempt = Schema.Struct({
  id: AdministrationPaymentAttemptId,
  state: Schema.Literals([
    "created",
    "pending",
    "paid",
    "failed",
    "cancelled",
    "expired",
  ]),
  refundState: Schema.Literals(["not_required", "required", "refunded"]),
  providerOrderId: Schema.NullOr(AdministrationNexiOrderId),
  provider: Schema.Literals(["nexi", "mock", "fio", "internal"]),
  providerLabel: Schema.String,
  stateLabel: Schema.String,
  /** The hold cleanup gave up on the payment after the local payment window. */
  abandoned: Schema.optionalKey(Schema.Boolean),
  failureCode: Schema.NullOr(Schema.String),
  amount: AdministrationMoney,
  refundTarget: Schema.NullOr(AdministrationMoney),
  refundedAmount: Schema.NullOr(AdministrationMoney),
  refundedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  providerOrderCreatedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
});

const ReservationStatusCode = Schema.Literals([
  "recovering_payment",
  "recovery_review",
  "refunded",
  "refund_required",
  "cancellation_issue",
  "abandoned",
  "cancelled",
  "confirmation_issue",
  "cancelling",
  "complete",
  "expired",
  "delivering_confirmation",
  "confirming",
  "payment_pending",
  "payment_failed",
  "payment_expired",
  "awaiting_payment",
  "starting",
  "in_progress",
  "withdrawn",
]);

const ReservationStatusNoteCode = Schema.Literals([
  "needs_refund",
  "recovery_in_progress",
  "recovery_review",
  "refunded",
  "refund_required",
  "payment_review",
  "cancelled_in_dotypos",
]);

/** A Workspace reservation as Admin UI lists show it. */
export const AdminReservationSummary = Schema.Struct({
  id: AdministrationWorkspaceReservationId,
  withdrawal: Schema.optionalKey(
    Schema.Struct({
      refundAmount: AdministrationMoney,
      refundAmountDue: AdministrationMoney,
      settlement: Schema.Literals([
        "settled",
        "in_progress",
        "needs_attention",
      ]),
    })
  ),
  dotyposReservationId: Schema.NullOr(AdministrationDotyposReservationId),
  customerId: AdministrationDotyposCustomerId,
  customer: Schema.NullOr(AdminCustomerView),
  liveDetailsAvailable: Schema.Boolean,
  startsAt: Schema.NullOr(Schema.String),
  endsAt: Schema.NullOr(Schema.String),
  setupStartsAt: Schema.NullOr(Schema.String),
  date: Schema.NullOr(Schema.String),
  type: AdministrationReservationFamily,
  product: AdminReservationProduct,
  typeLabel: Schema.String,
  purpose: Schema.NullOr(Schema.Literals(["personal", "business"])),
  status: Schema.Struct({
    group: AdministrationReservationStatusGroup,
    code: ReservationStatusCode,
    label: Schema.String,
  }),
  statusNote: Schema.NullOr(Schema.String),
  /**
   * A closed list to released websites, which reject the whole answer for a
   * code they don't know. Send a new one in a field of its own.
   */
  statusNoteCode: Schema.NullOr(ReservationStatusNoteCode),
  /**
   * What a restore left unfinished, shown in place of the status note. Absent
   * when nothing is, and from a backend that predates it.
   */
  restorationNoteCode: Schema.optionalKey(
    Schema.Literals(["confirmed_in_dotypos", "restoration_unfinished"])
  ),
  createdAt: Schema.String,
  latestPayment: Schema.NullOr(AdminPaymentAttempt),
  updatedAt: Schema.String,
});

export const AdminCustomerReservationPage = Schema.Struct({
  items: Schema.Array(AdminReservationSummary),
  page: Schema.Number,
  pageCount: Schema.Number,
  total: Schema.Number,
});

export const AdminCustomerActivity = Schema.Struct({
  reservations: Schema.Array(AdminReservationSummary),
  reservationHistoryTruncated: Schema.Boolean,
  transactions: Schema.Array(
    Schema.Struct({
      attempt: AdminPaymentAttempt,
      reservation: Schema.Struct({
        id: AdministrationWorkspaceReservationId,
        typeLabel: Schema.String,
        product: AdminReservationProduct,
      }),
    })
  ),
  transactionHistoryTruncated: Schema.Boolean,
  stats: Schema.Struct({
    reservationCount: Schema.Number,
    favoriteProduct: Schema.NullOr(Schema.String),
    favoriteReservationProduct: Schema.NullOr(AdminReservationProduct),
    revenue: Schema.Array(AdministrationMoney),
    discountSavings: Schema.Array(AdministrationMoney),
  }),
  marketingConsent: Schema.NullOr(AdministrationCustomerMarketingConsent),
});

/** A customer's reservations per day over the last 365 days, by product. */
export const AdminCustomerReservationActivity = Schema.Struct({
  from: CalendarDate,
  to: CalendarDate,
  /** Null when Dotypos couldn't be reached. */
  dates: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        date: CalendarDate,
        count: Schema.Number,
        category: Schema.Literals([
          "cowork-basic",
          "cowork-plus",
          "cowork-profi",
          "cowork-open-space",
          "cowork-reserved-desk",
          "meeting-room",
          "office",
          "table",
        ]),
      })
    )
  ),
});

/** The customer records or Dotypos couldn't be read. */
export class AdminCustomersUnavailable extends Schema.TaggedError<AdminCustomersUnavailable>()(
  "AdminCustomersUnavailable",
  {}
) {}

/** Some customer the export matches couldn't be read in full. */
export class AdminCustomerExportUnavailable extends Schema.TaggedError<AdminCustomerExportUnavailable>()(
  "AdminCustomerExportUnavailable",
  {}
) {}

/**
 * Customer administration: the customer list, search, a customer's profile,
 * activity and reservations, and the list export. Every call needs a current
 * administrator grant.
 */
export class AdminCustomersRpcs extends RpcGroup.make(
  Rpc.make("AdminCustomers.listCustomers", {
    payload: AdminCustomerListRequest,
    success: AdminCustomerPage,
    error: AdminCustomersUnavailable,
  }),
  Rpc.make("AdminCustomers.searchCustomers", {
    payload: AdminCustomerSearchQuery,
    success: AdminCustomerSearchResult,
    error: AdminCustomersUnavailable,
  }),
  Rpc.make("AdminCustomers.getCustomer", {
    payload: AdminCustomerRequest,
    success: AdminCustomerLookup,
    error: AdminCustomersUnavailable,
  }),
  Rpc.make("AdminCustomers.getCustomerActivity", {
    payload: AdminCustomerRequest,
    success: AdminCustomerActivity,
    error: AdminCustomersUnavailable,
  }),
  Rpc.make("AdminCustomers.getCustomerReservationActivity", {
    payload: AdminCustomerRequest,
    success: AdminCustomerReservationActivity,
    error: AdminCustomersUnavailable,
  }),
  Rpc.make("AdminCustomers.listCustomerReservations", {
    payload: AdminCustomerReservationsRequest,
    success: AdminCustomerReservationPage,
    error: AdminCustomersUnavailable,
  }),
  Rpc.make("AdminCustomers.exportCustomers", {
    payload: AdminCustomerExportRequest,
    success: Schema.Array(AdminCustomerSummary),
    error: Schema.Union([
      AdminCustomerExportUnavailable,
      AdminCustomersUnavailable,
    ]),
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
