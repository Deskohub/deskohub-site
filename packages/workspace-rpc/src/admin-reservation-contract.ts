import { Temporal } from "@js-temporal/polyfill";
import { Effect, Schema } from "effect";

// The admin API package's root pulls i18n and server modules into the RPC
// bundle, so the reservation contract is restated here under the same brands
// and checks. admin-reservation-contract.test.ts keeps it in step with the API.

const isCalendarDate = (value: string) => {
  try {
    return Temporal.PlainDate.from(value).toString() === value;
  } catch {
    return false;
  }
};

const administrationCalendarDate = Schema.String.check(
  Schema.makeFilter(isCalendarDate, {
    description: "A calendar date in YYYY-MM-DD format.",
  })
).annotate({ format: "date" });

const fieldWithDefault = <S extends Schema.Top>(schema: S, value: S["Type"]) =>
  schema.pipe(Schema.withDecodingDefaultTypeKey(Effect.succeed(value)));

const nullableField = <S extends Schema.Top>(schema: S) =>
  Schema.NullOr(schema).pipe(
    Schema.withDecodingDefaultTypeKey(Effect.succeed(null))
  );

export const AdministrationOverviewMetric = Schema.Struct({
  completed: Schema.Number,
  unavailable: Schema.Boolean,
  value: Schema.Number,
});
export type AdministrationOverviewMetric =
  typeof AdministrationOverviewMetric.Type;

/** A count the overview reports, or `unavailable` when it couldn't. */
export const AdministrationReservationSort = Schema.Literals([
  "created",
  "date",
  "reservation",
  "status",
]);
export type AdministrationReservationSort =
  typeof AdministrationReservationSort.Type;

export const AdministrationReservationSortDirection = Schema.Literals([
  "asc",
  "desc",
]);
export type AdministrationReservationSortDirection =
  typeof AdministrationReservationSortDirection.Type;

export const AdministrationWorkspaceReservationId = Schema.NonEmptyString.pipe(
  Schema.brand("WorkspaceReservationId")
).annotate({
  identifier: "WorkspaceReservationId",
  description: "Opaque identifier for a persisted Workspace reservation.",
});
export type AdministrationWorkspaceReservationId =
  typeof AdministrationWorkspaceReservationId.Type;

export const AdministrationDotyposCustomerId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposCustomerId")
).annotate({
  identifier: "DotyposCustomerId",
  description: "Opaque customer identifier assigned by Dotypos.",
});
export type AdministrationDotyposCustomerId =
  typeof AdministrationDotyposCustomerId.Type;

export const AdministrationDotyposReservationId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposReservationId")
).annotate({
  identifier: "DotyposReservationId",
  description: "Opaque reservation identifier assigned by Dotypos.",
});
export type AdministrationDotyposReservationId =
  typeof AdministrationDotyposReservationId.Type;

export const AdministrationDotyposTableId = Schema.NonEmptyString.pipe(
  Schema.brand("DotyposTableId")
).annotate({
  identifier: "DotyposTableId",
  description: "Opaque table identifier assigned by Dotypos.",
});
export type AdministrationDotyposTableId =
  typeof AdministrationDotyposTableId.Type;

const AdministrationDiscountApplicationId = Schema.NonEmptyString.pipe(
  Schema.brand("DiscountApplicationId")
).annotate({
  identifier: "DiscountApplicationId",
  description: "Opaque identifier for an immutable discount application.",
});

const AdministrationInvoiceId = Schema.String.check(Schema.isUUID())
  .pipe(Schema.brand("AdministrationInvoiceId"))
  .annotate({ identifier: "AdministrationInvoiceId" });

const AdministrationInvoiceNoticeState = Schema.Literals([
  "not_owed",
  "processing",
  "accepted",
  "failed",
]);

const AdministrationInvoiceNotices = Schema.Struct({
  customer: AdministrationInvoiceNoticeState,
  internal: AdministrationInvoiceNoticeState,
  needsAttention: Schema.Boolean,
});

/**
 * Who cancelled an invoice, when, through which channel and why, and the
 * corrective document (credit note) that reverses it.
 */
export const AdministrationReservationFamily = Schema.Literals([
  "cowork",
  "meeting-room",
  "office",
  "table",
]);
export type AdministrationReservationFamily =
  typeof AdministrationReservationFamily.Type;

/** The reservation states an admin list or campaign audience can filter by. */
const AdministrationReservationStatusFilter = Schema.Literals([
  "in_progress",
  "complete",
  "cancelled",
  "needs_refund",
]);

/**
 * The reservation states an admin list can filter by: every shared state,
 * plus `needs_attention`, the queue of everything staff have to act on: a
 * refund owed, a payment or late payment to review, or a cancellation,
 * confirmation, access update or withdrawal that is not getting through.
 * Campaign audiences keep the shared states, so stored audiences stay
 * readable by released `dhw` binaries.
 */
export const AdministrationReservationListStatusFilter = Schema.Literals([
  ...AdministrationReservationStatusFilter.literals,
  "needs_attention",
]);
export type AdministrationReservationListStatusFilter =
  typeof AdministrationReservationListStatusFilter.Type;

const AdministrationMoney = Schema.Struct({
  value: Schema.Number,
  exponent: Schema.Number,
  currency: Schema.String,
});

const withdrawalSettlement = Schema.Literals([
  "settled",
  "in_progress",
  "needs_attention",
]);

const reservationWithdrawalSummary = Schema.Struct({
  refundAmount: AdministrationMoney,
  settlement: withdrawalSettlement,
});

export const AdministrationReservationLifecycleStage = Schema.Literals([
  "started",
  "held",
  "paid",
  "complete",
  "hold_expired",
  "cancelling",
  "cancellation_failed",
  "cancelled",
]);
export type AdministrationReservationLifecycleStage =
  typeof AdministrationReservationLifecycleStage.Type;

export const AdministrationDiscountApplication = Schema.Struct({
  id: AdministrationDiscountApplicationId,
  label: Schema.String,
  amount: AdministrationMoney,
});
export type AdministrationDiscountApplication =
  typeof AdministrationDiscountApplication.Type;

export const AdministrationReservationAccessGrant = Schema.Struct({
  id: Schema.NonEmptyString,
  state: Schema.Literals([
    "pending",
    "provisioning",
    "issued",
    "expired",
    "uncertain",
    "failed",
  ]),
  provider: Schema.String,
  credentialType: Schema.String,
  deviceId: Schema.String,
  providerCredentialId: Schema.NullOr(Schema.String),
  accessName: Schema.String,
  scheduledStartsAt: Schema.String,
  startsAt: Schema.String,
  endsAt: Schema.String,
  provisioningStartedAt: Schema.NullOr(Schema.String),
  issuedAt: Schema.NullOr(Schema.String),
  failedAt: Schema.NullOr(Schema.String),
  failureCode: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  updatedAt: Schema.String,
});
export type AdministrationReservationAccessGrant =
  typeof AdministrationReservationAccessGrant.Type;

export const AdministrationReservationAccessMutation = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("retry-failed") }),
  Schema.Struct({ kind: Schema.Literal("reissue") }),
  Schema.Struct({
    kind: Schema.Literal("confirm-provider-credential-removed"),
    providerCredentialRemoved: Schema.Literal(true),
  }),
]);
export type AdministrationReservationAccessMutation =
  typeof AdministrationReservationAccessMutation.Type;

/** Each reservation-access mutation as an administration operation. */
const administrationWithdrawalStep = Schema.Struct({
  step: Schema.Literals([
    "receipt",
    "operator_notice",
    "contract_cancellation",
  ]),
  status: Schema.Literals(["done", "failed", "pending"]),
  doneAt: Schema.NullOr(Schema.String),
  attempts: Schema.Number.check(
    Schema.isInt(),
    Schema.isGreaterThanOrEqualTo(0)
  ),
  failureCode: Schema.NullOr(Schema.String),
  retryAt: Schema.NullOr(Schema.String),
});

export const AdministrationReservationWithdrawal = Schema.Struct({
  ...reservationWithdrawalSummary.fields,
  submittedAt: Schema.String,
  paidAmount: AdministrationMoney,
  refundBasis: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("full") }),
    Schema.Struct({
      kind: Schema.Literal("partial"),
      unit: Schema.Literals(["day", "hour"]),
      unstarted: Schema.Number,
      total: Schema.Number,
    }),
  ]),
  steps: Schema.Array(administrationWithdrawalStep),
});
export type AdministrationReservationWithdrawal =
  typeof AdministrationReservationWithdrawal.Type;

/** `in_progress` means this attempt could not acquire or keep the claim. */
export const AdministrationWithdrawalRetryResult = Schema.Struct({
  outcome: Schema.Literals([
    "settled",
    "failed",
    "already_settled",
    "in_progress",
  ]),
  withdrawal: AdministrationReservationWithdrawal,
});
export type AdministrationWithdrawalRetryResult =
  typeof AdministrationWithdrawalRetryResult.Type;

/** What restoring a cancelled reservation would do. */
export const AdministrationReservationRestoration = Schema.Struct({
  /** The cancellation email reached the customer; a restoration email can follow. */
  cancellationEmailRecorded: Schema.Boolean,
  /** The reservation hasn't ended, so restoring issues a new access code. */
  issuesNewAccess: Schema.Boolean,
  /**
   * The reservation's invoice was cancelled with it, so restoring issues and
   * sends a new invoice; the cancelled one and its credit note stay. False
   * when that invoice can't be opened, and from servers that predate invoice
   * reissue.
   */
  issuesNewInvoice: fieldWithDefault(Schema.Boolean, false),
  /** Some payment awaits a refund Nexi hasn't recorded; restoring clears it. */
  clearsRefundRequirement: Schema.Boolean,
  /** What Nexi already refunded, in total; null when nothing was refunded. */
  refundedPayment: Schema.NullOr(
    Schema.Struct({
      amount: AdministrationMoney,
      coverage: Schema.Literals(["full", "partial"]),
    })
  ),
});
export type AdministrationReservationRestoration =
  typeof AdministrationReservationRestoration.Type;

/**
 * What a restore of a reservation confirmed again still owes its customer.
 * Restoring the reservation again settles it.
 */
export const AdministrationReservationRestorationOwed = Schema.Struct({
  /** The customer was told about the cancellation, not yet about the restore. */
  email: Schema.Boolean,
  /** The invoice replacing the one the cancellation ended or withheld. */
  invoice: Schema.Boolean,
}).annotate({
  description:
    "What an earlier restore still owes the customer. Restoring the reservation again issues an owed invoice, and sends an owed email when sendRestorationEmail is true. Ask the operator whether to send an owed email or to end it with declineOwedRestorationEmail.",
});

const AdministrationPaymentAttemptId = Schema.NonEmptyString.pipe(
  Schema.brand("PaymentAttemptId")
).annotate({
  identifier: "PaymentAttemptId",
  description: "Opaque identifier for a persisted payment attempt.",
});

/**
 * A payment that ended unpaid while Nexi still holds money of it, which only
 * staff can settle.
 */
export const AdministrationUnsettledPayment = Schema.Struct({
  paymentAttemptId: AdministrationPaymentAttemptId,
  /**
   * `not_captured`: Nexi holds the money without charging it. `mismatch`: what
   * Nexi reports differs from the payment Workspace asked for, such as its
   * amount. `partly_refunded`: Nexi returned only part of it. A closed list to
   * released readers, which reject the whole reservation for a problem they
   * don't know.
   */
  problem: Schema.Literals(["not_captured", "mismatch", "partly_refunded"]),
}).annotate({
  description:
    "A card payment that ended unpaid in Workspace while Nexi still holds money of it. It pays for nothing here, so the operator has to return the money in Nexi: when problem is not_captured, by cancelling the authorization; when it is mismatch, by cancelling or refunding the payment after comparing its order with the reservation; when it is partly_refunded, by refunding the rest. Workspace asks Nexi again about every hour and drops the payment from this list once Nexi reports the money returned.",
});
export type AdministrationUnsettledPayment =
  typeof AdministrationUnsettledPayment.Type;

export const AdministrationReservationCancellationInput = Schema.Struct({
  force: Schema.optionalKey(Schema.Boolean),
  sendCancellationEmail: Schema.Boolean,
  /**
   * The invoice consequences the operator confirmed. When given, the server
   * refuses a cancellation whose consequences changed since; released `dhw`
   * binaries omit it.
   */
  confirmedConsequences: Schema.optionalKey(
    Schema.Struct({
      invoice: Schema.Boolean,
      customerNotice: Schema.Boolean,
    })
  ),
  /**
   * Finishes a cancellation staff made in Dotypos: the detail's
   * `dotyposCancellation` as the operator saw it. The server refuses it when
   * the booking changed in Dotypos since. Released `dhw` binaries omit it.
   */
  dotyposCancellation: Schema.optionalKey(
    Schema.Struct({
      bookingUpdatedAt: Schema.NullOr(Schema.String),
      cancelledInTime: Schema.optionalKey(
        Schema.Boolean.annotate({
          description:
            "Whether Dotypos cancelled the booking before the booked day ended in Prague. true returns its Entry pack entry to the customer; false keeps it used. Required when the reservation's dotyposCancellation.asksCancelledInTime is true. Ask the operator and pass their answer. Never assume, infer or default it; if they don't know, don't finish the cancellation.",
        })
      ),
    })
  ),
});
export type AdministrationReservationCancellationInput =
  typeof AdministrationReservationCancellationInput.Type;

export const AdministrationReservationCancellationResult = Schema.Struct({
  outcome: Schema.Literals(["cancelled", "already_cancelled"]),
  email: Schema.Literals(["not_requested", "sent", "failed"]),
  /**
   * The reservation's invoice cancelled with it; null when it had no live
   * invoice, and from servers that predate invoice cancellation.
   */
  invoice: nullableField(
    Schema.Struct({
      outcome: Schema.Literals(["cancelled", "already_cancelled"]),
      invoiceId: AdministrationInvoiceId,
      invoiceNumber: Schema.String,
      correctiveDocumentNumber: Schema.String,
      notices: AdministrationInvoiceNotices,
    })
  ),
});
export type AdministrationReservationCancellationResult =
  typeof AdministrationReservationCancellationResult.Type;

export const AdministrationReservationRestorationInput = Schema.Struct({
  /** Restore although Nexi already refunded some or all of the payment. */
  acknowledgeRefundedPayment: Schema.Boolean,
  /**
   * Send the restoration email; honoured only when the cancellation email was
   * recorded. On a reservation already restored it sends the email still owed.
   */
  sendRestorationEmail: Schema.Boolean.annotate({
    description:
      "Whether to email the customer that the reservation is restored. Only a customer who was emailed about the cancellation gets it. On a reservation already restored whose restorationOwed.email is true, true sends the owed email; false leaves it owed.",
  }),
  /**
   * On a reservation already restored: end the email still owed without
   * sending it. Released `dhw` binaries omit it, so rerunning their restore
   * never ends one.
   */
  declineOwedRestorationEmail: Schema.optionalKey(
    Schema.Boolean.annotate({
      description:
        "On a reservation already restored whose restorationOwed.email is true: true ends the owed email without ever sending it, when sendRestorationEmail is false. Only when the operator says not to email the customer.",
    })
  ),
});
export type AdministrationReservationRestorationInput =
  typeof AdministrationReservationRestorationInput.Type;

export const AdministrationReservationRestorationResult = Schema.Struct({
  outcome: Schema.Literals(["restored", "already_confirmed"]),
  email: Schema.Literals(["not_requested", "sent", "failed", "not_available"]),
  /** `failed` keeps the restore; retrying access recovers the grant. */
  access: Schema.Literals(["issued", "failed", "not_needed"]),
  /**
   * The new invoice issued for the one cancelled with the reservation; null
   * when none was owed, and from servers that predate invoice reissue. A
   * failure keeps the restore; the number is set when the invoice was issued
   * but not sent. `retrying`: Workspace retries it. `failed`: nothing retries
   * it on its own; the customer can request it from the invoice link, and
   * restoring again issues it. `not_issued`: the cancelled invoice could not
   * be opened, so none was issued.
   */
  invoice: nullableField(
    Schema.Struct({
      outcome: Schema.Literals(["issued", "retrying", "failed", "not_issued"]),
      invoiceId: Schema.NullOr(AdministrationInvoiceId),
      invoiceNumber: Schema.NullOr(Schema.String),
    })
  ),
});
export type AdministrationReservationRestorationResult =
  typeof AdministrationReservationRestorationResult.Type;

export const AdministrationReservationActivity = Schema.Struct({
  from: administrationCalendarDate,
  to: administrationCalendarDate,
  /** Null when Dotypos couldn't be reached. */
  dates: Schema.NullOr(
    Schema.Array(
      Schema.Struct({
        date: administrationCalendarDate,
        count: Schema.Number,
      })
    )
  ),
});
export type AdministrationReservationActivity =
  typeof AdministrationReservationActivity.Type;

/** A customer's completed reservations per day over the last 365 days. */
