import {
  AdministrationDotyposCustomerId,
  AdministrationDotyposReservationId,
  AdministrationDotyposTableId,
  AdministrationWorkspaceReservationId,
} from "@deskohub/workspace-admin-api/identifiers";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import {
  AdminCustomerView,
  AdminPaymentAttempt,
  AdminReservationProduct,
  AdminReservationSummary,
} from "./admin-customers";
import { StaffOrder } from "./admin-payments";
import {
  AdministrationDiscountApplication,
  AdministrationOverviewMetric,
  AdministrationReservationAccessGrant,
  AdministrationReservationAccessMutation,
  AdministrationReservationActivity,
  AdministrationReservationCancellationInput,
  AdministrationReservationCancellationResult,
  AdministrationReservationFamily,
  AdministrationReservationLifecycleStage,
  AdministrationReservationListStatusFilter,
  AdministrationReservationRestoration,
  AdministrationReservationRestorationInput,
  AdministrationReservationRestorationOwed,
  AdministrationReservationRestorationResult,
  AdministrationReservationSort,
  AdministrationReservationSortDirection,
  AdministrationReservationWithdrawal,
  AdministrationUnsettledPayment,
  AdministrationWithdrawalRetryResult,
} from "./admin-reservation-contract";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireAdministrator } from "./caller";

// The domain types these mirror live in `@deskohub/workspace-domain`, which a
// contract may not import; the identifiers it brands are restated here under
// the same brands.
const InvoiceId = Schema.String.check(Schema.isUUID()).pipe(
  Schema.brand("InvoiceId")
);
const InvoiceNumber = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9/-]+$/)
).pipe(Schema.brand("InvoiceNumber"));

const PositiveInt = Schema.Number.check(
  Schema.isInt(),
  Schema.isGreaterThanOrEqualTo(1)
);

const ClosedDateRange = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
});

/** The Overview's reservation counts for today, the next 30 days and the last 7. */
export const AdminReservationOverview = Schema.Struct({
  ranges: Schema.Struct({
    today: ClosedDateRange,
    upcoming: ClosedDateRange,
    lastSevenDays: ClosedDateRange,
  }),
  today: AdministrationOverviewMetric,
  upcoming: AdministrationOverviewMetric,
  lastSevenDays: AdministrationOverviewMetric,
});

const AdminOverviewCustomerMetric = Schema.Struct({
  customers: Schema.Array(
    Schema.Struct({
      customer: Schema.NullOr(AdminCustomerView),
      customerId: AdministrationDotyposCustomerId,
    })
  ),
  unavailable: Schema.Boolean,
  value: Schema.Number,
});

/** The Overview: reservation counts and the last week's customers. */
export const AdminOverview = Schema.Struct({
  ...AdminReservationOverview.fields,
  uniqueCustomers: AdminOverviewCustomerMetric,
  newCustomers: AdminOverviewCustomerMetric,
});

const reservationListCriteria = {
  customerId: Schema.optionalKey(AdministrationDotyposCustomerId),
  date: Schema.optionalKey(Schema.String),
  direction: Schema.optionalKey(AdministrationReservationSortDirection),
  from: Schema.optionalKey(Schema.String),
  sort: Schema.optionalKey(AdministrationReservationSort),
  status: Schema.optionalKey(AdministrationReservationListStatusFilter),
  to: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(AdministrationReservationFamily),
  /** Also list the days customers booked with a pass. */
  includePassDays: Schema.optionalKey(Schema.Boolean),
};

export const AdminReservationListRequest = Schema.Struct({
  ...reservationListCriteria,
  page: Schema.optionalKey(PositiveInt),
});

/** The list filters and order of a reservation export, which has no pages. */
export const AdminReservationExportRequest = Schema.Struct(
  reservationListCriteria
);

export const AdminReservationPage = Schema.Struct({
  items: Schema.Array(AdminReservationSummary),
  page: Schema.Number,
  pageCount: Schema.Number,
  total: Schema.Number,
  dateFilterUnavailable: Schema.Boolean,
  dateSortUnavailable: Schema.Boolean,
});

export const AdminReservationRequest = Schema.Struct({
  reservationId: AdministrationWorkspaceReservationId,
});

export const AdminReservationLookupRequest = Schema.Struct({
  identifier: Schema.Trim.check(Schema.isNonEmpty()),
});

/** A Dotypos booking as Admin UI lists show it. */
export const AdminBookingSummary = Schema.Struct({
  id: AdministrationDotyposReservationId,
  customerId: Schema.NullOr(AdministrationDotyposCustomerId),
  customer: Schema.NullOr(AdminCustomerView),
  startsAt: Schema.String,
  endsAt: Schema.String,
  seats: Schema.String,
  status: Schema.Literals(["NEW", "CONFIRMED", "CANCELLED"]),
  statusLabel: Schema.String,
  tableId: Schema.NullOr(AdministrationDotyposTableId),
  tableName: Schema.NullOr(Schema.String),
  tableLocation: Schema.NullOr(Schema.String),
  linkedReservation: Schema.NullOr(
    Schema.Struct({
      id: AdministrationWorkspaceReservationId,
      label: Schema.String,
      product: AdminReservationProduct,
    })
  ),
  createdAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Schema.String),
});

export const AdminBookingListRequest = Schema.Struct({
  date: Schema.String,
  direction: Schema.optionalKey(AdministrationReservationSortDirection),
  page: Schema.optionalKey(PositiveInt),
  sort: Schema.optionalKey(Schema.Literals(["booking", "status"])),
});

export const AdminBookingPage = Schema.Struct({
  items: Schema.Array(AdminBookingSummary),
  page: Schema.Number,
  pageCount: Schema.Number,
  total: Schema.Number,
});

export const AdminBookingRequest = Schema.Struct({
  bookingId: AdministrationDotyposReservationId,
});

export const AdminBookingDetail = Schema.Struct({
  booking: AdminBookingSummary,
  references: Schema.Struct({
    bookingId: AdministrationDotyposReservationId,
    customerId: Schema.NullOr(AdministrationDotyposCustomerId),
    workspaceReservationId: Schema.NullOr(AdministrationWorkspaceReservationId),
  }),
});

/** What a booking's breadcrumb names it by. */
export const AdminBookingBreadcrumb = Schema.Struct({
  startsAt: Schema.String,
  tableName: Schema.NullOr(Schema.String),
});

const ReservationTimelineEvent = Schema.Struct({
  source: Schema.Literal("reservation"),
  kind: Schema.Literals([
    "workflow_created",
    "reservation_held",
    "payment_recorded",
    "payment_started",
    "payment_completed",
    "payment_unsuccessful",
    "payment_failed",
    "reservation_confirmed",
    "access_delivered",
    "access_sent",
    "confirmation_failed",
    "hold_expired",
    "hold_cancelled",
    "reservation_cancelled",
    "late_payment_recovery_started",
    "late_payment_recovered",
    "late_payment_recovery_refund_required",
    "late_payment_recovery_review_required",
  ]),
});

const PaymentTimelineEvent = Schema.Union([
  Schema.Struct({
    source: Schema.Literal("payment"),
    kind: Schema.Literal("attemptStarted"),
    attemptId: Schema.String,
    provider: Schema.Literals(["nexi", "mock", "fio", "internal"]),
  }),
  Schema.Struct({
    source: Schema.Literal("payment"),
    kind: Schema.Literal("refundRecorded"),
  }),
  Schema.Struct({
    source: Schema.Literal("payment"),
    kind: Schema.Literal("attemptEnded"),
    outcome: Schema.Literals(["abandoned", "failed", "unsuccessful"]),
  }),
  Schema.Struct({
    source: Schema.Literal("payment"),
    kind: Schema.Literal("orderCreated"),
    estimated: Schema.Boolean,
  }),
  Schema.Struct({
    source: Schema.Literal("payment"),
    kind: Schema.Literal("operationReported"),
    outcome: Schema.Literals([
      "authorized",
      "executed",
      "other",
      "refund",
      "reversal",
    ]),
    operationType: Schema.optionalKey(Schema.String),
    operationResult: Schema.optionalKey(Schema.String),
    channel: Schema.optionalKey(Schema.String),
  }),
]);

/** One entry of a reservation's timeline. */
export const AdminTimelineItem = Schema.Struct({
  id: Schema.String,
  event: Schema.Union([ReservationTimelineEvent, PaymentTimelineEvent]),
  title: Schema.String,
  description: Schema.String,
  occurredAt: Schema.String,
  tone: Schema.Literals(["neutral", "positive", "warning"]),
  href: Schema.optionalKey(Schema.TemplateLiteral(["#", Schema.String])),
});

const AdminReservationAuthor = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("account"),
    customerId: Schema.NullOr(AdministrationDotyposCustomerId),
    email: Schema.String,
    displayName: Schema.String,
    hasName: Schema.Boolean,
    lifecycle: Schema.Literals(["active", "expired", "deleted"]),
  }),
  Schema.Struct({ kind: Schema.Literal("deleted") }),
  Schema.Struct({ kind: Schema.Literal("unavailable") }),
]);

const AdminReservationLifecycle = Schema.Struct({
  currentStage: AdministrationReservationLifecycleStage,
  condition: Schema.Literals([
    "late_payment_recovery_in_progress",
    "late_payment_recovery_review",
    "late_payment_refunded",
    "late_payment_refund_required",
    "cancellation_needs_attention",
    "payment_abandoned",
    "reservation_cancelled",
    "confirmation_issue",
    "cancelled_in_dotypos",
    "cancelling",
    "access_delivered",
    "waiting_for_cleanup",
    "being_confirmed",
    "payment_needs_review",
    "awaiting_another_payment",
    "payment_expired",
    "payment_failed",
    "awaiting_payment",
    "payment_received",
    "creating_hold",
  ]),
  label: Schema.String,
  reachedStages: Schema.Array(AdministrationReservationLifecycleStage),
  tone: Schema.Literals(["attention", "neutral", "positive"]),
});

const AdminReservationOperatorNotice = Schema.Struct({
  kind: Schema.Literals([
    "late_payment_recovery_in_progress",
    "late_payment_recovered",
    "late_payment_recovery_review_required",
    "late_payment_refunded",
    "late_payment_refund_required",
    "payment_review",
  ]),
  status: Schema.Literals(["error", "success", "warning"]),
});

/** The reservation's latest invoice and how it stands. */
const AdminReservationInvoice = Schema.Struct({
  id: InvoiceId,
  invoiceNumber: InvoiceNumber,
  state: Schema.Literals(["live", "cancelled"]),
  cancellationCause: Schema.NullOr(
    Schema.Literals(["invoice_cancellation", "reservation_cancellation"])
  ),
  archived: Schema.Boolean,
  customerNotice: Schema.Literals(["owed", "not_owed"]),
});

/** A Workspace reservation with everything its Admin UI page shows. */
export const AdminReservationDetail = Schema.Struct({
  author: Schema.NullOr(AdminReservationAuthor),
  canCancel: Schema.Boolean,
  /**
   * The booking is cancelled in Dotypos and Workspace still holds it, so
   * cancelling the reservation finishes that cancellation without writing to
   * Dotypos. Null otherwise; absent from a backend that
   * predates finishing one.
   */
  dotyposCancellation: Schema.optionalKey(
    Schema.NullOr(
      Schema.Struct({
        /** The booking's Dotypos version, to send back when finishing. */
        bookingUpdatedAt: Schema.NullOr(Schema.String),
        /**
         * Workspace first saw the cancellation after the booked day, so staff
         * must say whether it was made before the day ended.
         */
        asksCancelledInTime: Schema.Boolean,
      })
    )
  ),
  withdrawal: Schema.NullOr(AdministrationReservationWithdrawal),
  canRestore: Schema.Boolean,
  restoration: Schema.NullOr(AdministrationReservationRestoration),
  /**
   * What a restore of this reservation still owes its customer; restoring it
   * again settles it. Null when nothing is; absent from a backend that
   * predates it.
   */
  restorationOwed: Schema.optionalKey(
    Schema.NullOr(AdministrationReservationRestorationOwed)
  ),
  invoice: Schema.NullOr(AdminReservationInvoice),
  reservation: AdminReservationSummary,
  booking: Schema.NullOr(AdminBookingSummary),
  lifecycle: AdminReservationLifecycle,
  operatorNotice: Schema.NullOr(AdminReservationOperatorNotice),
  timeline: Schema.Array(AdminTimelineItem),
  /**
   * Payments that ended unpaid while Nexi still holds money of theirs. Absent
   * from a backend that predates it.
   */
  unsettledPayments: Schema.optionalKey(
    Schema.Array(AdministrationUnsettledPayment)
  ),
  paymentAttempts: Schema.Array(AdminPaymentAttempt),
  orders: Schema.Array(StaffOrder),
  discounts: Schema.Array(AdministrationDiscountApplication),
  accessGrant: Schema.NullOr(AdministrationReservationAccessGrant),
  otherCustomerReservations: Schema.Array(AdminReservationSummary),
  sameDateReservations: Schema.Array(AdminReservationSummary),
  references: Schema.Struct({
    workspaceReservationId: AdministrationWorkspaceReservationId,
    dotyposReservationId: Schema.NullOr(AdministrationDotyposReservationId),
    customerId: AdministrationDotyposCustomerId,
  }),
});

/** The reservation records, Dotypos or PostHog history couldn't be read. */
export class AdminReservationsUnavailable extends Schema.TaggedError<AdminReservationsUnavailable>()(
  "AdminReservationsUnavailable",
  {}
) {}

/** Some reservation the export matches couldn't be read in full. */
export class AdminReservationExportUnavailable extends Schema.TaggedError<AdminReservationExportUnavailable>()(
  "AdminReservationExportUnavailable",
  {}
) {}

/** Cancelling a reservation, with the invoice consequences the operator confirmed. */
export const AdminReservationCancellationRequest = Schema.Struct({
  reservationId: AdministrationWorkspaceReservationId,
  ...AdministrationReservationCancellationInput.fields,
});

/** Restoring a cancelled reservation. */
export const AdminReservationRestorationRequest = Schema.Struct({
  reservationId: AdministrationWorkspaceReservationId,
  ...AdministrationReservationRestorationInput.fields,
});

/** Recovering a reservation's door access. */
export const AdminReservationAccessMutationRequest = Schema.Struct({
  reservationId: AdministrationWorkspaceReservationId,
  mutation: AdministrationReservationAccessMutation,
});

/** The door access state a recovery left. */
export const AdminReservationAccessMutationResult = Schema.Struct({
  grantState: AdministrationReservationAccessGrant.fields.state,
});

/** What Nexi already refunded of a reservation an administrator restores. */
export const AdminRestorationRefundedPayment = Schema.Struct({
  amount: Schema.Struct({
    value: Schema.Number,
    exponent: Schema.Number,
    currency: Schema.String,
  }),
  coverage: Schema.Literals(["full", "partial"]),
});

/** Why a cancellation or restore stopped, for the operator's language. */
export const AdminReservationRefusalReason = Schema.Literals([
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
  "cancellation_in_progress",
  "superseded",
  "refund_acknowledgement_required",
  "refund_check_failed",
  "table_unavailable",
  "entry_unavailable",
  "changed_in_dotypos",
  "access_uncertain",
]);

/** The reservation administration refused or stopped a cancellation or restore. */
export class AdminReservationMutationRefused extends Schema.TaggedError<AdminReservationMutationRefused>()(
  "AdminReservationMutationRefused",
  {
    code: Schema.Literals([
      "not_found",
      "not_cancellable",
      "cancellation_failed",
      "not_restorable",
      "restoration_failed",
    ]),
    reason: AdminReservationRefusalReason,
    refundedPayment: Schema.optionalKey(AdminRestorationRefundedPayment),
  }
) {}

/** Door access recovery stopped. */
export class AdminReservationAccessRefused extends Schema.TaggedError<AdminReservationAccessRefused>()(
  "AdminReservationAccessRefused",
  {
    reason: Schema.Literals([
      "not_found",
      "invalid_state",
      "retryable_failure",
      "recovery_failed",
    ]),
  }
) {}

/** The reservation has no withdrawal to settle. */
export class AdminReservationWithdrawalNotFound extends Schema.TaggedError<AdminReservationWithdrawalNotFound>()(
  "AdminReservationWithdrawalNotFound",
  {}
) {}

/**
 * Reservation administration: the Overview, the reservation and booking
 * lists, one reservation or booking, the reservation export, and the
 * cancellation, restore, withdrawal settlement and access recovery of one
 * reservation.
 * Every call needs a current administrator grant.
 */
export class AdminReservationsRpcs extends RpcGroup.make(
  Rpc.make("AdminReservations.getOverview", {
    success: AdminOverview,
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.getReservationOverview", {
    success: AdminReservationOverview,
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.countReservationsNeedingAttention", {
    success: Schema.Number,
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.countReservationsNeedingRefund", {
    success: Schema.Number,
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.getReservationActivity", {
    success: AdministrationReservationActivity,
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.listReservations", {
    payload: AdminReservationListRequest,
    success: AdminReservationPage,
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.exportReservations", {
    payload: AdminReservationExportRequest,
    success: Schema.Array(AdminReservationSummary),
    error: Schema.Union([
      AdminReservationExportUnavailable,
      AdminReservationsUnavailable,
    ]),
  }),
  Rpc.make("AdminReservations.getReservation", {
    payload: AdminReservationRequest,
    success: Schema.NullOr(AdminReservationDetail),
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.getReservationProduct", {
    payload: AdminReservationRequest,
    success: Schema.NullOr(AdminReservationProduct),
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.findReservationId", {
    payload: AdminReservationLookupRequest,
    success: Schema.NullOr(AdministrationWorkspaceReservationId),
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.listBookings", {
    payload: AdminBookingListRequest,
    success: AdminBookingPage,
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.getBooking", {
    payload: AdminBookingRequest,
    success: Schema.NullOr(AdminBookingDetail),
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.getBookingBreadcrumb", {
    payload: AdminBookingRequest,
    success: Schema.NullOr(AdminBookingBreadcrumb),
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.cancelReservation", {
    payload: AdminReservationCancellationRequest,
    success: Mutation(AdministrationReservationCancellationResult),
    error: Schema.Union([
      AdminReservationsUnavailable,
      AdminReservationMutationRefused,
    ]),
  }),
  Rpc.make("AdminReservations.restoreReservation", {
    payload: AdminReservationRestorationRequest,
    success: Mutation(AdministrationReservationRestorationResult),
    error: Schema.Union([
      AdminReservationsUnavailable,
      AdminReservationMutationRefused,
    ]),
  }),
  Rpc.make("AdminReservations.settleWithdrawal", {
    payload: AdminReservationRequest,
    success: Mutation(AdministrationWithdrawalRetryResult),
    error: Schema.Union([
      AdminReservationsUnavailable,
      AdminReservationWithdrawalNotFound,
    ]),
  }),
  Rpc.make("AdminReservations.mutateAccess", {
    payload: AdminReservationAccessMutationRequest,
    success: Mutation(AdminReservationAccessMutationResult),
    error: Schema.Union([
      AdminReservationsUnavailable,
      AdminReservationAccessRefused,
    ]),
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
