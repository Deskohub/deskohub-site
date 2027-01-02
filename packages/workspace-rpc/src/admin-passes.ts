import { supportedLocales } from "@deskohub/i18n/locale-registry";
import {
  AdministrationAccountId,
  AdministrationPassId,
  AdministrationPaymentAttemptId,
  AdministrationTrimmedDotyposCustomerId,
  AdministrationTrimmedDotyposTableId,
  AdministrationWorkspaceReservationId,
} from "@deskohub/workspace-admin-api/identifiers";
import {
  AdministrationHeldPassChange,
  AdministrationPassProduct,
  AdministrationPassWithdrawal,
  AdministrationPassWithdrawalDay,
} from "@deskohub/workspace-admin-api/passes";
import {
  AdministrationPaymentAttemptState,
  AdministrationPaymentRefundState,
  AdministrationUnsettledPaymentProblem,
} from "@deskohub/workspace-admin-api/payment-attempts";
import {
  AdministrationWithdrawalRetryOutcome,
  AdministrationWithdrawalSettlement,
  AdministrationWithdrawalStep,
} from "@deskohub/workspace-admin-api/withdrawals";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireAdministrator } from "./caller";

// The domain package stays outside the contract, so what only the domain
// brands is restated here under the same brands.
const PassLegalEvidenceEventId = Schema.NonEmptyString.pipe(
  Schema.brand("LegalEvidenceEventId")
);
const PassDate = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/)
).pipe(Schema.brand("PlainDate"));
const Instant = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/)
);

const PassMoney = Schema.Struct({
  value: Schema.Int,
  exponent: Schema.Int,
  currency: Schema.String,
});

const PassTier = Schema.Literals([
  "open-space",
  "reserved-desk",
  "reserved-desk-workstation",
]);
const StoredPassStatus = Schema.Literals([
  "pending_payment",
  "active",
  "depleted",
  "expired",
  "cancelled",
  "withdrawn",
  "void",
]);
const PassStatus = Schema.Literals([
  "pending_payment",
  "active",
  "depleted",
  "expired",
  "cancelled",
  "withdrawn",
  "void",
  "scheduled",
]);

/** Which passes the administrator lists, and the page to show. */
export const AdminPassListRequest = Schema.Struct({
  product: Schema.optionalKey(AdministrationPassProduct),
  tier: Schema.optionalKey(PassTier),
  status: Schema.optionalKey(PassStatus),
  source: Schema.optionalKey(
    Schema.Literals(["paid", "gift", "complimentary"])
  ),
  query: Schema.optionalKey(
    Schema.Trim.check(Schema.isMinLength(2), Schema.isMaxLength(256))
  ),
  page: Schema.optionalKey(
    Schema.Int.check(Schema.isBetween({ minimum: 1, maximum: 100_000 }))
  ),
});

/** A pass holder or buyer, named when their Dotypos profile was read. */
const AdminPassParty = Schema.Struct({
  customerId: Schema.NullOr(AdministrationTrimmedDotyposCustomerId),
  name: Schema.NullOr(
    Schema.Struct({
      displayName: Schema.String,
      hasName: Schema.Boolean,
      lifecycle: Schema.Literals(["active", "deleted", "expired"]),
    })
  ),
  email: Schema.NullOr(Schema.String),
  deleted: Schema.Boolean,
});

/** A pass as the Admin UI lists it. */
export const AdminPassSummary = Schema.Struct({
  id: AdministrationPassId,
  product: AdministrationPassProduct,
  tier: PassTier,
  entryCount: Schema.NullOr(Schema.Literals([5, 10])),
  entriesLeft: Schema.NullOr(Schema.Int),
  status: PassStatus,
  validFrom: PassDate,
  validUntil: PassDate,
  accessEndsOn: Schema.NullOr(PassDate),
  day: Schema.NullOr(Schema.Int),
  complimentary: Schema.Boolean,
  /** Staff have to settle money of its payment. Absent when they don't. */
  paymentNeedsReview: Schema.optionalKey(Schema.Boolean),
  claimed: Schema.NullOr(Schema.Boolean),
  holder: AdminPassParty,
  buyer: Schema.NullOr(AdminPassParty),
  paid: Schema.NullOr(PassMoney),
});

/** One page of the pass list. */
export const AdminPassPage = Schema.Struct({
  passes: Schema.Array(AdminPassSummary),
  total: Schema.Int,
  hasNextPage: Schema.Boolean,
  searchIncomplete: Schema.Boolean,
});

export const AdminPassRequest = Schema.Struct({ passId: AdministrationPassId });

const PassWithdrawalProduct = {
  passId: AdministrationPassId,
  product: AdministrationPassProduct,
};

/** A day whose booking is still in Dotypos, why, and where to find it there. */
const UnreleasedPassDay = Schema.Struct({
  date: PassDate,
  reason: AdministrationPassWithdrawalDay.fields.reason,
  bookedOn: Schema.Array(PassDate),
});

/** A customer's withdrawal from a pass, how far it got and what holds it up. */
export const AdminPassWithdrawal = Schema.Struct({
  ...PassWithdrawalProduct,
  submittedAt: Instant,
  refundAmount: PassMoney,
  settlement: AdministrationWithdrawalSettlement,
  steps: Schema.Array(
    Schema.Struct({
      step: AdministrationWithdrawalStep.fields.step,
      status: AdministrationWithdrawalStep.fields.status,
      doneAt: Schema.NullOr(Instant),
      attempts: Schema.Int,
      failureCode: Schema.NullOr(Schema.String),
      retryAt: Schema.NullOr(Instant),
    })
  ),
  isHeldUp: Schema.Boolean,
  blocker: AdministrationPassWithdrawal.fields.blocker,
  days: Schema.Array(UnreleasedPassDay),
  givenAwayDays: Schema.Array(
    Schema.Struct({ date: PassDate, bookedOn: Schema.Array(PassDate) })
  ),
});

/** The oldest held-up pass withdrawals; `total` counts all of them. */
export const AdminHeldPassWithdrawals = Schema.Struct({
  total: Schema.Int,
  withdrawals: Schema.Array(
    Schema.Struct({ ...PassWithdrawalProduct, submittedAt: Instant })
  ),
});

/** The oldest held-up pass changes; `total` counts all of them. */
export const AdminHeldPassChanges = Schema.Struct({
  total: Schema.Int,
  changes: Schema.Array(
    Schema.Struct({
      passId: AdministrationPassId,
      product: AdministrationPassProduct,
      change: AdministrationHeldPassChange.fields.change,
      requestedAt: Instant,
      lastAttemptAt: Schema.NullOr(Instant),
      isBeingUndone: Schema.Boolean,
      days: Schema.Array(PassDate),
      undecidedBookings: Schema.Array(
        Schema.Struct({
          reservationId: AdministrationWorkspaceReservationId,
          day: PassDate,
        })
      ),
    })
  ),
});

/** Ended passes that still have bookings; `total` counts all of them. */
export const AdminUnreleasedPasses = Schema.Struct({
  total: Schema.Int,
  passes: Schema.Array(
    Schema.Struct({
      passId: AdministrationPassId,
      validFrom: PassDate,
      days: Schema.Array(UnreleasedPassDay),
    })
  ),
});

/** What retrying a pass withdrawal did, and how it stands now. */
export const AdminPassWithdrawalRetryResult = Schema.Struct({
  outcome: AdministrationWithdrawalRetryOutcome,
  withdrawal: AdminPassWithdrawal,
});

const PassChangeRefusalReason = Schema.Literals([
  "not-found",
  "changed",
  "pending-change",
  "successor-present",
  "overlapping-pass",
  "invalid-validity",
  "refund-limit",
  "first-use",
  "pending-claims",
  "holder-unavailable",
  "capacity",
  "provider",
]);

/** What the forms that change a pass start from, and what each would refuse. */
const PassAdjustment = Schema.Struct({
  passId: AdministrationPassId,
  /** The holder a reassignment has to replace, at this version. */
  holderAccountId: AdministrationAccountId,
  holderVersion: Schema.Int,
  product: AdministrationPassProduct,
  validFrom: PassDate,
  validUntil: PassDate,
  validityRange: Schema.NullOr(
    Schema.Struct({ earliest: PassDate, latest: Schema.NullOr(PassDate) })
  ),
  today: PassDate,
  paidValue: Schema.NullOr(Schema.Int),
  complimentary: Schema.Boolean,
  refundable: Schema.Boolean,
  refundLimit: Schema.Int,
  refundCredits: Schema.Array(
    Schema.Struct({ from: PassDate, until: PassDate, value: Schema.Int })
  ),
  unassignedRefund: Schema.Int,
  cancellationRefund: Schema.Int,
  offersReassignment: Schema.Boolean,
  refusals: Schema.Struct({
    validity: Schema.NullOr(PassChangeRefusalReason),
    reassign: Schema.NullOr(PassChangeRefusalReason),
    cancel: Schema.NullOr(PassChangeRefusalReason),
  }),
});

/**
 * A change staff made to the pass. It names no account: neither who asked for
 * it nor whom the pass went to.
 */
const PassChangeAuditEntry = Schema.Struct({
  requestId: Schema.String,
  requestedAt: Instant,
  reason: Schema.String,
  change: AdministrationHeldPassChange.fields.change,
  status: Schema.Literals(["completed", "failed", "pending"]),
  /** Days whose booking staff may have to check. */
  conflicts: Schema.Array(PassDate),
  /** Bookings that wait for staff to decide whether their entry goes back. */
  undecided: Schema.Array(
    Schema.Struct({
      reservationId: AdministrationWorkspaceReservationId,
      day: PassDate,
    })
  ),
  /** Days that left the pass, by reason. */
  givenAway: Schema.Array(PassDate),
  cancelled: Schema.Array(PassDate),
  passed: Schema.Array(PassDate),
});

/** The changes a pass allows now, or none, and the latest ones made to it. */
const PassActions = Schema.Struct({
  adjustment: Schema.NullOr(PassAdjustment),
  audit: Schema.Array(PassChangeAuditEntry),
});

/** One pass with its payments, consent, withdrawal, entries, days and desk moves. */
export const AdminPassDetail = Schema.Struct({
  pass: AdminPassSummary,
  storedStatus: StoredPassStatus,
  today: PassDate,
  accessEndsOn: Schema.NullOr(PassDate),
  paymentState: Schema.Literals([
    "not_started",
    "pending",
    "paid",
    "failed",
    "cancelled",
    "expired",
    "complimentary",
  ]),
  fulfillmentState: Schema.Literals([
    "not_started",
    "processing",
    "awaiting_delivery",
    "fulfilled",
    "failed",
  ]),
  activePaymentAttemptId: Schema.NullOr(AdministrationPaymentAttemptId),
  createdAt: Instant,
  paidAt: Schema.NullOr(Instant),
  coffee: Schema.Boolean,
  monitor: Schema.NullOr(
    Schema.Literals(["2x27-qhd", "2x32-qhd", "2x27-4k", "2x32-4k"])
  ),
  attempts: Schema.Array(
    Schema.Struct({
      id: AdministrationPaymentAttemptId,
      state: AdministrationPaymentAttemptState,
      provider: Schema.Literals(["nexi", "mock", "fio", "internal"]),
      providerOrderId: Schema.NullOr(Schema.String),
      refundState: AdministrationPaymentRefundState,
      refundTargetValue: Schema.NullOr(Schema.Int),
      refundedAmountValue: Schema.NullOr(Schema.Int),
      refundedAt: Schema.NullOr(Instant),
      value: Schema.Int,
      exponent: Schema.Int,
      currency: Schema.String,
      createdAt: Instant,
      /**
       * Why money Nexi reports of an unpaid payment needs staff, or null when
       * it doesn't. Absent from a backend that predates it.
       */
      unsettledProblem: Schema.optionalKey(
        Schema.NullOr(AdministrationUnsettledPaymentProblem)
      ),
    })
  ),
  consent: Schema.Array(
    Schema.Struct({
      id: PassLegalEvidenceEventId,
      documentKey: Schema.String,
      documentPath: Schema.String,
      accepted: Schema.Boolean,
      acceptedAt: Instant,
      acknowledgements: Schema.NullOr(
        Schema.Struct({
          earlyPerformanceConsent: Schema.optionalKey(Schema.Literal(true)),
          /** The flags of one product are read by older websites only. */
          entryPackEarlyStartRequested: Schema.optionalKey(
            Schema.Literal(true)
          ),
          unlimitedPassEarlyStartRequested: Schema.optionalKey(
            Schema.Literal(true)
          ),
        })
      ),
    })
  ),
  withdrawal: Schema.NullOr(
    Schema.Struct({
      submittedAt: Instant,
      cancelledAt: Schema.NullOr(Instant),
      value: Schema.Int,
      currency: Schema.String,
      exponent: Schema.Int,
    })
  ),
  claims: Schema.Array(
    Schema.Struct({
      date: PassDate,
      reservationId: AdministrationWorkspaceReservationId,
      status: Schema.Literals(["reserved", "consumed", "released"]),
    })
  ),
  days: Schema.Array(
    Schema.Struct({
      id: AdministrationWorkspaceReservationId,
      date: Schema.NullOr(PassDate),
      tableId: Schema.NullOr(AdministrationTrimmedDotyposTableId),
      accessIssued: Schema.Boolean,
      status: Schema.Literals([
        "draft",
        "creating_hold",
        "held",
        "hold_expired",
        "confirming",
        "confirmed",
        "cancelling",
        "cancelled",
        "cancellation_failed",
      ]),
    })
  ),
  moves: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      date: Schema.NullOr(PassDate),
      sourceTableId: AdministrationTrimmedDotyposTableId,
      targetTableId: AdministrationTrimmedDotyposTableId,
      requestedAt: Instant,
      attachedAt: Schema.NullOr(Instant),
      ambiguousAt: Schema.NullOr(Instant),
      settledAt: Schema.NullOr(Instant),
    })
  ),
  /** Desk names Dotypos gives the pass's tables; empty when Dotypos can't answer. */
  deskLabels: Schema.Array(
    Schema.Struct({
      tableId: AdministrationTrimmedDotyposTableId,
      label: Schema.String,
    })
  ),
  /** Absent without a withdrawal, and from a backend that predates it. */
  withdrawalProgress: Schema.optionalKey(AdminPassWithdrawal),
  /**
   * Absent while pass administration is closed there, and from a backend that
   * predates it.
   */
  actions: Schema.optionalKey(PassActions),
});

/** The pass, or none when no pass has that ID. */
export const AdminPassLookup = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("found"), pass: AdminPassDetail }),
  Schema.Struct({ kind: Schema.Literal("absent") }),
]);

export const AdminCustomerPassesRequest = Schema.Struct({
  customerId: AdministrationTrimmedDotyposCustomerId,
});

/** The passes a customer holds, those they bought for others, and what they spent. */
export const AdminCustomerPasses = Schema.Struct({
  held: Schema.Array(AdminPassSummary),
  boughtForOthers: Schema.Array(AdminPassSummary),
  spent: Schema.Array(PassMoney),
});

export const AdminReservationPassLinksRequest = Schema.Struct({
  reservationIds: Schema.Array(AdministrationWorkspaceReservationId).check(
    Schema.isMaxLength(500)
  ),
});

/** The pass each reservation was booked on; reservations without one are left out. */
export const AdminReservationPassLink = Schema.Struct({
  reservationId: AdministrationWorkspaceReservationId,
  product: AdministrationPassProduct,
  passId: AdministrationPassId,
});

const PassRefundValue = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 2_147_483_647 })
);
const PassRecipient = {
  email: Schema.Trim.check(Schema.isNonEmpty()),
  recipientName: Schema.optionalKey(
    Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(120))
  ),
};
const PassGrantSelection = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("entry-pack"),
    tier: PassTier,
    size: Schema.Literals([5, 10]),
  }),
  Schema.Struct({
    startDate: PassDate,
    tier: Schema.Literal("open-space"),
    coffee: Schema.Boolean,
  }),
  Schema.Struct({ startDate: PassDate, tier: Schema.Literal("reserved-desk") }),
  Schema.Struct({
    startDate: PassDate,
    tier: Schema.Literal("reserved-desk-workstation"),
    monitorOption: Schema.Literals([
      "2x27-qhd",
      "2x32-qhd",
      "2x27-4k",
      "2x32-4k",
    ]),
  }),
]);

/**
 * A pass grant, reassignment, validity change or cancellation the
 * administrator asked for, in the locale of any email it sends. The request
 * ID makes a repeated call replay the first answer.
 */
export const AdminPassChangeRequest = Schema.Struct({
  locale: Schema.Literals(supportedLocales),
  requestId: Schema.String.check(Schema.isUUID()),
  reason: Schema.Trim.check(Schema.isMinLength(1), Schema.isMaxLength(500)),
  change: Schema.TaggedUnion({
    grant: { ...PassRecipient, selection: PassGrantSelection },
    reassign: {
      ...PassRecipient,
      passId: AdministrationPassId,
      expectedHolderAccountId: AdministrationAccountId,
      expectedHolderVersion: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    },
    validity: {
      passId: AdministrationPassId,
      expectedValidUntil: PassDate,
      lastDay: PassDate,
      refundValue: PassRefundValue,
    },
    cancel: {
      passId: AdministrationPassId,
      expectedValidUntil: PassDate,
      refundValue: PassRefundValue,
      sendCancellationEmail: Schema.Boolean,
    },
  }),
});

/** Where the change stands: done, failed at a provider, or still settling. */
export const AdminPassChangeResult = Schema.Struct({
  passId: AdministrationPassId,
  status: Schema.Literals(["completed", "failed", "pending"]),
});

/** The pass refused the change; the reason says why. */
export class AdminPassChangeRefused extends Schema.TaggedError<AdminPassChangeRefused>()(
  "AdminPassChangeRefused",
  { reason: PassChangeRefusalReason }
) {}

/** The pass has no customer withdrawal to retry. */
export class AdminPassWithdrawalNotFound extends Schema.TaggedError<AdminPassWithdrawalNotFound>()(
  "AdminPassWithdrawalNotFound",
  {}
) {}

/** The pass records or Dotypos couldn't be read. */
export class AdminPassesUnavailable extends Schema.TaggedError<AdminPassesUnavailable>()(
  "AdminPassesUnavailable",
  {}
) {}

/**
 * Pass administration: the pass list and search, one pass, a customer's
 * passes, the passes behind reservations, pass changes, and held-up pass changes and
 * withdrawals with their retry. Every call needs a current administrator
 * grant.
 */
export class AdminPassesRpcs extends RpcGroup.make(
  Rpc.make("AdminPasses.getAvailability", {
    success: Schema.Boolean,
    error: AdminPassesUnavailable,
  }),
  Rpc.make("AdminPasses.listPasses", {
    payload: AdminPassListRequest,
    success: AdminPassPage,
    error: AdminPassesUnavailable,
  }),
  Rpc.make("AdminPasses.getPass", {
    payload: AdminPassRequest,
    success: AdminPassLookup,
    error: AdminPassesUnavailable,
  }),
  Rpc.make("AdminPasses.listCustomerPasses", {
    payload: AdminCustomerPassesRequest,
    success: AdminCustomerPasses,
    error: AdminPassesUnavailable,
  }),
  Rpc.make("AdminPasses.listReservationPassLinks", {
    payload: AdminReservationPassLinksRequest,
    success: Schema.Array(AdminReservationPassLink),
    error: AdminPassesUnavailable,
  }),
  Rpc.make("AdminPasses.changePass", {
    payload: AdminPassChangeRequest,
    success: AdminPassChangeResult,
    error: Schema.Union([AdminPassChangeRefused, AdminPassesUnavailable]),
  }),
  Rpc.make("AdminPasses.listHeldChanges", {
    success: AdminHeldPassChanges,
    error: AdminPassesUnavailable,
  }),
  Rpc.make("AdminPasses.listUnreleased", {
    success: AdminUnreleasedPasses,
    error: AdminPassesUnavailable,
  }),
  Rpc.make("AdminPasses.listHeldWithdrawals", {
    success: AdminHeldPassWithdrawals,
    error: AdminPassesUnavailable,
  }),
  Rpc.make("AdminPasses.retryWithdrawal", {
    payload: AdminPassRequest,
    success: Mutation(AdminPassWithdrawalRetryResult),
    error: Schema.Union([AdminPassWithdrawalNotFound, AdminPassesUnavailable]),
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
