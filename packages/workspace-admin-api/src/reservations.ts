import { Schema } from "effect";
import { administrationCalendarDate } from "./calendar-date";
import {
  AdministrationDiscountApplicationId,
  AdministrationDotyposCustomerId,
  AdministrationDotyposReservationId,
  AdministrationInvoiceId,
  AdministrationPaymentAttemptId,
  AdministrationWorkspaceReservationId,
} from "./identifiers";
import { AdministrationInvoiceNotices } from "./invoices";
import { AdministrationMoney } from "./money";
import { AdministrationUnsettledPaymentProblem } from "./payment-attempts";
import { fieldWithDefault, nullableField } from "./response-fields";
import {
  AdministrationWithdrawalRetryOutcome,
  AdministrationWithdrawalSettlement,
  AdministrationWithdrawalStep,
} from "./withdrawals";

export const AdministrationOverviewMetric = Schema.Struct({
  completed: Schema.Number,
  unavailable: Schema.Boolean,
  value: Schema.Number,
});
export type AdministrationOverviewMetric =
  typeof AdministrationOverviewMetric.Type;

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

export const AdministrationReservationStatusGroup = Schema.Literals([
  "attention",
  "in_progress",
  "complete",
  "cancelled",
]);
export type AdministrationReservationStatusGroup =
  typeof AdministrationReservationStatusGroup.Type;

/** The reservation product families. */
export const AdministrationReservationFamily = Schema.Literals([
  "cowork",
  "meeting-room",
  "office",
  "table",
]);
export type AdministrationReservationFamily =
  typeof AdministrationReservationFamily.Type;

/** The reservation states an admin list or campaign audience can filter by. */
export const AdministrationReservationStatusFilter = Schema.Literals([
  "in_progress",
  "complete",
  "cancelled",
  "needs_refund",
]);
export type AdministrationReservationStatusFilter =
  typeof AdministrationReservationStatusFilter.Type;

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

export const reservationWithdrawalSummary = Schema.Struct({
  refundAmount: AdministrationMoney,
  settlement: AdministrationWithdrawalSettlement,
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

export const AdministrationReservationLifecycleTone = Schema.Literals([
  "attention",
  "neutral",
  "positive",
]);

export const AdministrationTimelineTone = Schema.Literals([
  "neutral",
  "positive",
  "warning",
]);

/** Whether a reservation is for the customer personally or their business. */
export const AdministrationReservationPurpose = Schema.Literals([
  "personal",
  "business",
]);

/** A Dotypos booking's own status. */
export const AdministrationBookingStatus = Schema.Literals([
  "NEW",
  "CONFIRMED",
  "CANCELLED",
]);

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
  steps: Schema.Array(AdministrationWithdrawalStep),
});
export type AdministrationReservationWithdrawal =
  typeof AdministrationReservationWithdrawal.Type;

export const AdministrationWithdrawalRetryResult = Schema.Struct({
  outcome: AdministrationWithdrawalRetryOutcome,
  withdrawal: AdministrationReservationWithdrawal,
});
export type AdministrationWithdrawalRetryResult =
  typeof AdministrationWithdrawalRetryResult.Type;

/** What Nexi already refunded of a reservation, in total. */
export const AdministrationRefundedPayment = Schema.Struct({
  amount: AdministrationMoney,
  coverage: Schema.Literals(["full", "partial"]),
});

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
  refundedPayment: Schema.NullOr(AdministrationRefundedPayment),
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

/**
 * A payment that ended unpaid while Nexi still holds money of it, which only
 * staff can settle.
 */
export const AdministrationUnsettledPayment = Schema.Struct({
  paymentAttemptId: AdministrationPaymentAttemptId,
  problem: AdministrationUnsettledPaymentProblem,
}).annotate({
  description:
    "A card payment that ended unpaid in Workspace while Nexi still holds money of it. It pays for nothing here, so the operator has to return the money in Nexi: when problem is not_captured, by cancelling the authorization; when it is mismatch, by cancelling or refunding the payment after comparing its order with the reservation; when it is partly_refunded, by refunding the rest. Workspace asks Nexi again about every hour and drops the payment from this list once Nexi reports the money returned.",
});
export type AdministrationUnsettledPayment =
  typeof AdministrationUnsettledPayment.Type;

/** What cancelling or restoring a booking does to the pass entry that paid it. */
export const AdministrationReservationPassEntryOutcome = Schema.Literals([
  "returned",
  "kept",
  "staff_decides",
  "taken_again",
]);
export type AdministrationReservationPassEntryOutcome =
  typeof AdministrationReservationPassEntryOutcome.Type;

/**
 * How a booking was paid and what cancelling it owes back, by the rule the
 * cancellation itself follows; for a cancelled booking, what restoring it
 * finds.
 */
export const AdministrationReservationPaymentFacts = Schema.Struct({
  /** `pass`: an Entry pack entry or an Unlimited pass covered it. */
  funding: Schema.Literals(["paid", "free", "pass", "unpaid"]),
  /** One entry per currency; empty when no money came in. */
  amounts: Schema.Array(
    Schema.Struct({
      paid: AdministrationMoney,
      /** What the customer already got back. */
      returned: AdministrationMoney,
      /** What the customer is still owed once the booking is cancelled, or restored. */
      toReturn: AdministrationMoney,
      /** The awaited refund that restoring the cancelled booking drops. */
      dropped: AdministrationMoney,
    })
  ),
  /** Null when no Entry pack entry paid for the booking. */
  passEntry: Schema.NullOr(AdministrationReservationPassEntryOutcome),
}).annotate({
  description:
    "How the booking was paid and what happens to that money. Show it to the operator before cancelling or restoring. funding: paid, free (nothing to pay), pass (an Entry pack entry or Unlimited pass), unpaid. amounts, one entry per currency when money came in, every extra or repeated bank transfer included: paid, returned (already refunded), toReturn (still owed to the customer after the cancellation, or for a cancelled booking after its restore) and dropped (the awaited refund a restore no longer owes; zero unless the booking is cancelled). No refund is sent automatically. passEntry: cancelling returns the entry to its pack (returned), leaves it used (kept) or needs the operator's answer (staff_decides); restoring uses it again (taken_again).",
});
export type AdministrationReservationPaymentFacts =
  typeof AdministrationReservationPaymentFacts.Type;

/** The version of the facts the operator confirmed, which the server checks again. */
const confirmedFactsVersion = Schema.optionalKey(
  Schema.String.annotate({
    description:
      "The reservation's factsVersion from the same read whose customer, product, time and paymentFacts the operator saw and confirmed. The server changes nothing when any of them differs now: read the reservation again, show it and ask the operator again. Always pass it when the reservation has one.",
  })
);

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
  /** Released `dhw` binaries omit it, and the check is skipped. */
  confirmedFactsVersion,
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
  /** Released `dhw` binaries omit it, and the check is skipped. */
  confirmedFactsVersion,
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

/**
 * Reservations per day over the last 365 days, counting every Workspace-linked
 * live reservation, including new and cancelled ones.
 */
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

/** The records a Dotypos booking belongs to. */
export const AdministrationBookingReferences = Schema.Struct({
  bookingId: AdministrationDotyposReservationId,
  customerId: Schema.NullOr(AdministrationDotyposCustomerId),
  workspaceReservationId: Schema.NullOr(AdministrationWorkspaceReservationId),
});

/** The records a reservation is held under. */
export const AdministrationReservationReferences = Schema.Struct({
  workspaceReservationId: AdministrationWorkspaceReservationId,
  dotyposReservationId: Schema.NullOr(AdministrationDotyposReservationId),
  customerId: AdministrationDotyposCustomerId,
});

/** A cancellation staff made in Dotypos, for the operator to finish. */
export const AdministrationReservationDotyposCancellation = Schema.Struct({
  /** The booking's Dotypos version, to send back when finishing. */
  bookingUpdatedAt: Schema.NullOr(Schema.String),
  /**
   * Workspace first saw the cancellation after the booked day, so staff
   * must say whether it was made before the day ended.
   */
  asksCancelledInTime: Schema.Boolean,
});
