// Reservation administration contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const tagged = (tag: string) => Schema.TaggedStruct(tag, {});
const reservationsUnavailable = tagged("AdminReservationsUnavailable");

const Money = Schema.Struct({
  value: Schema.Number,
  exponent: Schema.Number,
  currency: Schema.String,
});
const Product = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("cowork"),
    tier: Schema.Literals([
      "basic",
      "plus",
      "profi",
      "open-space",
      "reserved-desk",
    ]),
  }),
  Schema.Struct({ kind: Schema.Literal("meeting-room") }),
  Schema.Struct({ kind: Schema.Literal("office") }),
  Schema.Struct({ kind: Schema.Literal("table") }),
]);
const Customer = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  hasName: Schema.Boolean,
  lifecycle: Schema.Literals(["active", "expired", "deleted"]),
  email: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
});
const Attempt = Schema.Struct({
  id: Schema.String,
  state: Schema.Literals([
    "created",
    "pending",
    "paid",
    "failed",
    "cancelled",
    "expired",
  ]),
  refundState: Schema.Literals(["not_required", "required", "refunded"]),
  providerOrderId: Schema.NullOr(Schema.String),
  provider: Schema.Literals(["nexi", "mock", "fio", "internal"]),
  providerLabel: Schema.String,
  stateLabel: Schema.String,
  failureCode: Schema.NullOr(Schema.String),
  amount: Money,
  refundTarget: Schema.NullOr(Money),
  refundedAmount: Schema.NullOr(Money),
  refundedAt: Schema.NullOr(Schema.String),
  createdAt: Schema.String,
  providerOrderCreatedAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.String,
});
const Reservation = Schema.Struct({
  id: Schema.String,
  withdrawal: Schema.optionalKey(
    Schema.Struct({
      refundAmount: Money,
      refundAmountDue: Money,
      settlement: Schema.Literals([
        "settled",
        "in_progress",
        "needs_attention",
      ]),
    })
  ),
  dotyposReservationId: Schema.NullOr(Schema.String),
  customerId: Schema.String,
  customer: Schema.NullOr(Customer),
  liveDetailsAvailable: Schema.Boolean,
  startsAt: Schema.NullOr(Schema.String),
  endsAt: Schema.NullOr(Schema.String),
  setupStartsAt: Schema.NullOr(Schema.String),
  date: Schema.NullOr(Schema.String),
  type: Schema.Literals(["cowork", "meeting-room", "office", "table"]),
  product: Product,
  typeLabel: Schema.String,
  purpose: Schema.NullOr(Schema.Literals(["personal", "business"])),
  status: Schema.Struct({
    group: Schema.Literals([
      "attention",
      "in_progress",
      "complete",
      "cancelled",
    ]),
    code: Schema.Literals([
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
    ]),
    label: Schema.String,
  }),
  statusNote: Schema.NullOr(Schema.String),
  statusNoteCode: Schema.NullOr(
    Schema.Literals([
      "needs_refund",
      "recovery_in_progress",
      "recovery_review",
      "refunded",
      "refund_required",
      "payment_review",
      "cancelled_in_dotypos",
    ])
  ),
  createdAt: Schema.String,
  latestPayment: Schema.NullOr(Attempt),
  updatedAt: Schema.String,
});
const NexiOperation = Schema.Struct({
  orderId: Schema.optional(Schema.String),
  operationId: Schema.optional(Schema.String),
  channel: Schema.optional(Schema.String),
  operationType: Schema.optional(Schema.String),
  operationResult: Schema.optional(Schema.String),
  operationTime: Schema.optional(Schema.String),
  amount: Schema.optional(Schema.String),
  currency: Schema.optional(Schema.String),
  cancelledOperationId: Schema.optional(Schema.String),
});
const StaffOrder = Schema.Struct({
  orderId: Schema.String,
  provider: Schema.NullOr(
    Schema.Struct({
      orderId: Schema.String,
      amount: Schema.optional(Schema.String),
      currency: Schema.optional(Schema.String),
      authorizedAmount: Schema.optional(Schema.String),
      capturedAmount: Schema.optional(Schema.String),
      lastOperationTime: Schema.optional(Schema.String),
      lastOperationType: Schema.optional(Schema.String),
      operations: Schema.Array(NexiOperation),
    })
  ),
  providerAvailable: Schema.Boolean,
  providerStatus: Schema.Literals([
    "available",
    "not_found",
    "not_returned",
    "unavailable",
  ]),
  link: Schema.NullOr(
    Schema.Struct({
      paymentAttemptId: Schema.String,
      reservationId: Schema.String,
      state: Schema.Literals([
        "created",
        "pending",
        "paid",
        "failed",
        "cancelled",
        "expired",
      ]),
      refundState: Schema.Literals(["not_required", "required", "refunded"]),
      stateLabel: Schema.String,
      failureCode: Schema.NullOr(Schema.String),
      amount: Money,
      refundTarget: Schema.NullOr(Money),
      refundedAmount: Schema.NullOr(Money),
      refundedAt: Schema.NullOr(Schema.String),
      attemptCreatedAt: Schema.String,
      providerOrderCreatedAt: Schema.NullOr(Schema.String),
      providerOrderCreatedAtEstimated: Schema.Boolean,
      updatedAt: Schema.String,
    })
  ),
});

const ClosedDateRange = Schema.Struct({
  from: Schema.String,
  to: Schema.String,
});
const OverviewMetric = Schema.Struct({
  completed: Schema.Number,
  unavailable: Schema.Boolean,
  value: Schema.Number,
});
const ReservationOverview = Schema.Struct({
  ranges: Schema.Struct({
    today: ClosedDateRange,
    upcoming: ClosedDateRange,
    lastSevenDays: ClosedDateRange,
  }),
  today: OverviewMetric,
  upcoming: OverviewMetric,
  lastSevenDays: OverviewMetric,
});
const OverviewCustomerMetric = Schema.Struct({
  customers: Schema.Array(
    Schema.Struct({
      customer: Schema.NullOr(Customer),
      customerId: Schema.String,
    })
  ),
  unavailable: Schema.Boolean,
  value: Schema.Number,
});
const Overview = Schema.Struct({
  ...ReservationOverview.fields,
  uniqueCustomers: OverviewCustomerMetric,
  newCustomers: OverviewCustomerMetric,
});

const listCriteria = {
  customerId: Schema.optionalKey(Schema.String),
  date: Schema.optionalKey(Schema.String),
  direction: Schema.optionalKey(Schema.Literals(["asc", "desc"])),
  from: Schema.optionalKey(Schema.String),
  sort: Schema.optionalKey(
    Schema.Literals(["created", "date", "reservation", "status"])
  ),
  status: Schema.optionalKey(
    Schema.Literals([
      "in_progress",
      "complete",
      "cancelled",
      "needs_refund",
      "needs_attention",
    ])
  ),
  to: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(
    Schema.Literals(["cowork", "meeting-room", "office", "table"])
  ),
  includePassDays: Schema.optionalKey(Schema.Boolean),
};
const reservationRequest = Schema.Struct({ reservationId: Schema.String });
const bookingRequest = Schema.Struct({ bookingId: Schema.String });

const BookingSummary = Schema.Struct({
  id: Schema.String,
  customerId: Schema.NullOr(Schema.String),
  customer: Schema.NullOr(Customer),
  startsAt: Schema.String,
  endsAt: Schema.String,
  seats: Schema.String,
  status: Schema.Literals(["NEW", "CONFIRMED", "CANCELLED"]),
  statusLabel: Schema.String,
  tableId: Schema.NullOr(Schema.String),
  tableName: Schema.NullOr(Schema.String),
  tableLocation: Schema.NullOr(Schema.String),
  linkedReservation: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      label: Schema.String,
      product: Product,
    })
  ),
  createdAt: Schema.NullOr(Schema.String),
  updatedAt: Schema.NullOr(Schema.String),
});
const BookingPage = Schema.Struct({
  items: Schema.Array(BookingSummary),
  page: Schema.Number,
  pageCount: Schema.Number,
  total: Schema.Number,
});
const BookingDetail = Schema.Struct({
  booking: BookingSummary,
  references: Schema.Struct({
    bookingId: Schema.String,
    customerId: Schema.NullOr(Schema.String),
    workspaceReservationId: Schema.NullOr(Schema.String),
  }),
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
    "late_payment",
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
const TimelineItem = Schema.Struct({
  id: Schema.String,
  event: Schema.Union([ReservationTimelineEvent, PaymentTimelineEvent]),
  title: Schema.String,
  description: Schema.String,
  occurredAt: Schema.String,
  tone: Schema.Literals(["neutral", "positive", "warning"]),
  href: Schema.optionalKey(Schema.String),
});
const LifecycleStage = Schema.Literals([
  "started",
  "held",
  "paid",
  "complete",
  "hold_expired",
  "cancelling",
  "cancellation_failed",
  "cancelled",
]);
const Withdrawal = Schema.Struct({
  refundAmount: Money,
  settlement: Schema.Literals(["settled", "in_progress", "needs_attention"]),
  submittedAt: Schema.String,
  paidAmount: Money,
  refundBasis: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("full") }),
    Schema.Struct({
      kind: Schema.Literal("partial"),
      unit: Schema.Literals(["day", "hour"]),
      unstarted: Schema.Number,
      total: Schema.Number,
    }),
  ]),
  steps: Schema.Array(
    Schema.Struct({
      step: Schema.Literals([
        "receipt",
        "operator_notice",
        "contract_cancellation",
      ]),
      status: Schema.Literals(["done", "failed", "pending"]),
      doneAt: Schema.NullOr(Schema.String),
      attempts: Schema.Number,
      failureCode: Schema.NullOr(Schema.String),
      retryAt: Schema.NullOr(Schema.String),
    })
  ),
});

const ReservationDetail = Schema.Struct({
  author: Schema.NullOr(
    Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("account"),
        customerId: Schema.NullOr(Schema.String),
        email: Schema.String,
        displayName: Schema.String,
        hasName: Schema.Boolean,
        lifecycle: Schema.Literals(["active", "expired", "deleted"]),
      }),
      Schema.Struct({ kind: Schema.Literal("deleted") }),
      Schema.Struct({ kind: Schema.Literal("unavailable") }),
    ])
  ),
  canCancel: Schema.Boolean,
  withdrawal: Schema.NullOr(Withdrawal),
  canRestore: Schema.Boolean,
  restoration: Schema.NullOr(
    Schema.Struct({
      cancellationEmailRecorded: Schema.Boolean,
      issuesNewAccess: Schema.Boolean,
      issuesNewInvoice: Schema.Boolean,
      clearsRefundRequirement: Schema.Boolean,
      refundedPayment: Schema.NullOr(
        Schema.Struct({
          amount: Money,
          coverage: Schema.Literals(["full", "partial"]),
        })
      ),
    })
  ),
  invoice: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
      invoiceNumber: Schema.String,
      state: Schema.Literals(["live", "cancelled"]),
      cancellationCause: Schema.NullOr(
        Schema.Literals(["invoice_cancellation", "reservation_cancellation"])
      ),
      archived: Schema.Boolean,
      customerNotice: Schema.Literals(["owed", "not_owed"]),
    })
  ),
  reservation: Reservation,
  booking: Schema.NullOr(BookingSummary),
  lifecycle: Schema.Struct({
    currentStage: LifecycleStage,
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
    reachedStages: Schema.Array(LifecycleStage),
    tone: Schema.Literals(["attention", "neutral", "positive"]),
  }),
  operatorNotice: Schema.NullOr(
    Schema.Struct({
      kind: Schema.Literals([
        "late_payment_recovery_in_progress",
        "late_payment_recovered",
        "late_payment_recovery_review_required",
        "late_payment_refunded",
        "late_payment_refund_required",
        "payment_review",
      ]),
      status: Schema.Literals(["error", "success", "warning"]),
    })
  ),
  timeline: Schema.Array(TimelineItem),
  paymentAttempts: Schema.Array(Attempt),
  orders: Schema.Array(StaffOrder),
  discounts: Schema.Array(
    Schema.Struct({ id: Schema.String, label: Schema.String, amount: Money })
  ),
  accessGrant: Schema.NullOr(
    Schema.Struct({
      id: Schema.String,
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
    })
  ),
  otherCustomerReservations: Schema.Array(Reservation),
  sameDateReservations: Schema.Array(Reservation),
  references: Schema.Struct({
    workspaceReservationId: Schema.String,
    dotyposReservationId: Schema.NullOr(Schema.String),
    customerId: Schema.String,
  }),
});

const RefusalReason = Schema.Literals([
  "not_found",
  "delivery_in_progress",
  "confirmation_in_progress",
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
  "changed_in_dotypos",
  "access_uncertain",
]);
const mutationRefused = Schema.TaggedStruct("AdminReservationMutationRefused", {
  code: Schema.Literals([
    "not_found",
    "not_cancellable",
    "cancellation_failed",
    "not_restorable",
    "restoration_failed",
  ]),
  reason: RefusalReason,
  refundedPayment: Schema.optionalKey(
    Schema.Struct({
      amount: Money,
      coverage: Schema.Literals(["full", "partial"]),
    })
  ),
});
const accessRefused = Schema.TaggedStruct("AdminReservationAccessRefused", {
  reason: Schema.Literals([
    "not_found",
    "invalid_state",
    "retryable_failure",
    "recovery_failed",
  ]),
});
const mutation = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, invalidated: Schema.Array(Schema.String) });
const InvoiceNoticeState = Schema.Literals([
  "not_owed",
  "processing",
  "accepted",
  "failed",
]);
const CancellationResult = Schema.Struct({
  outcome: Schema.Literals(["cancelled", "already_cancelled"]),
  email: Schema.Literals(["not_requested", "sent", "failed"]),
  invoice: Schema.NullOr(
    Schema.Struct({
      outcome: Schema.Literals(["cancelled", "already_cancelled"]),
      invoiceId: Schema.String,
      invoiceNumber: Schema.String,
      correctiveDocumentNumber: Schema.String,
      notices: Schema.Struct({
        customer: InvoiceNoticeState,
        internal: InvoiceNoticeState,
        needsAttention: Schema.Boolean,
      }),
    })
  ),
});
const RestorationResult = Schema.Struct({
  outcome: Schema.Literals(["restored", "already_confirmed"]),
  email: Schema.Literals(["not_requested", "sent", "failed", "not_available"]),
  access: Schema.Literals(["issued", "failed", "not_needed"]),
  invoice: Schema.NullOr(
    Schema.Struct({
      outcome: Schema.Literals(["issued", "retrying", "failed", "not_issued"]),
      invoiceId: Schema.NullOr(Schema.String),
      invoiceNumber: Schema.NullOr(Schema.String),
    })
  ),
});

const schemasFor = (tag: string) => {
  switch (tag) {
    case "AdminReservations.getOverview":
      return {
        request: Schema.Void,
        success: Overview,
        error: reservationsUnavailable,
      };
    case "AdminReservations.getReservationOverview":
      return {
        request: Schema.Void,
        success: ReservationOverview,
        error: reservationsUnavailable,
      };
    case "AdminReservations.countReservationsNeedingAttention":
    case "AdminReservations.countReservationsNeedingRefund":
      return {
        request: Schema.Void,
        success: Schema.Number,
        error: reservationsUnavailable,
      };
    case "AdminReservations.getReservationActivity":
      return {
        request: Schema.Void,
        success: Schema.Struct({
          from: Schema.String,
          to: Schema.String,
          dates: Schema.NullOr(
            Schema.Array(
              Schema.Struct({ date: Schema.String, count: Schema.Number })
            )
          ),
        }),
        error: reservationsUnavailable,
      };
    case "AdminReservations.listReservations":
      return {
        request: Schema.Struct({
          ...listCriteria,
          page: Schema.optionalKey(Schema.Number),
        }),
        success: Schema.Struct({
          items: Schema.Array(Reservation),
          page: Schema.Number,
          pageCount: Schema.Number,
          total: Schema.Number,
          dateFilterUnavailable: Schema.Boolean,
          dateSortUnavailable: Schema.Boolean,
        }),
        error: reservationsUnavailable,
      };
    case "AdminReservations.exportReservations":
      return {
        request: Schema.Struct(listCriteria),
        success: Schema.Array(Reservation),
        error: Schema.Union([
          tagged("AdminReservationExportUnavailable"),
          reservationsUnavailable,
        ]),
      };
    case "AdminReservations.getReservation":
      return {
        request: reservationRequest,
        success: Schema.NullOr(ReservationDetail),
        error: reservationsUnavailable,
      };
    case "AdminReservations.getReservationProduct":
      return {
        request: reservationRequest,
        success: Schema.NullOr(Product),
        error: reservationsUnavailable,
      };
    case "AdminReservations.findReservationId":
      return {
        request: Schema.Struct({ identifier: Schema.String }),
        success: Schema.NullOr(Schema.String),
        error: reservationsUnavailable,
      };
    case "AdminReservations.listBookings":
      return {
        request: Schema.Struct({
          date: Schema.String,
          direction: Schema.optionalKey(Schema.Literals(["asc", "desc"])),
          page: Schema.optionalKey(Schema.Number),
          sort: Schema.optionalKey(Schema.Literals(["booking", "status"])),
        }),
        success: BookingPage,
        error: reservationsUnavailable,
      };
    case "AdminReservations.getBooking":
      return {
        request: bookingRequest,
        success: Schema.NullOr(BookingDetail),
        error: reservationsUnavailable,
      };
    case "AdminReservations.getBookingBreadcrumb":
      return {
        request: bookingRequest,
        success: Schema.NullOr(
          Schema.Struct({
            startsAt: Schema.String,
            tableName: Schema.NullOr(Schema.String),
          })
        ),
        error: reservationsUnavailable,
      };
    case "AdminReservations.cancelReservation":
      return {
        request: Schema.Struct({
          reservationId: Schema.String,
          force: Schema.optionalKey(Schema.Boolean),
          sendCancellationEmail: Schema.Boolean,
          confirmedConsequences: Schema.optionalKey(
            Schema.Struct({
              invoice: Schema.Boolean,
              customerNotice: Schema.Boolean,
            })
          ),
        }),
        success: mutation(CancellationResult),
        error: Schema.Union([reservationsUnavailable, mutationRefused]),
      };
    case "AdminReservations.restoreReservation":
      return {
        request: Schema.Struct({
          reservationId: Schema.String,
          acknowledgeRefundedPayment: Schema.Boolean,
          sendRestorationEmail: Schema.Boolean,
        }),
        success: mutation(RestorationResult),
        error: Schema.Union([reservationsUnavailable, mutationRefused]),
      };
    case "AdminReservations.settleWithdrawal":
      return {
        request: reservationRequest,
        success: mutation(
          Schema.Struct({
            outcome: Schema.Literals([
              "settled",
              "failed",
              "already_settled",
              "in_progress",
            ]),
            withdrawal: Withdrawal,
          })
        ),
        error: Schema.Union([
          reservationsUnavailable,
          tagged("AdminReservationWithdrawalNotFound"),
        ]),
      };
    case "AdminReservations.mutateAccess":
      return {
        request: Schema.Struct({
          reservationId: Schema.String,
          mutation: Schema.Union([
            Schema.Struct({ kind: Schema.Literal("retry-failed") }),
            Schema.Struct({
              kind: Schema.Literal("confirm-provider-credential-removed"),
              providerCredentialRemoved: Schema.Literal(true),
            }),
          ]),
        }),
        success: mutation(
          Schema.Struct({
            grantState: Schema.Literals([
              "pending",
              "provisioning",
              "issued",
              "expired",
              "uncertain",
              "failed",
            ]),
          })
        ),
        error: Schema.Union([reservationsUnavailable, accessRefused]),
      };
    default:
      throw new Error(`Unknown reservation administration RPC: ${tag}`);
  }
};

export const readAdminReservationsBaseline = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor, makeUnsafe } = yield* RpcSerialization.RpcSerialization;
    const decode = <
      S extends Schema.Top & { readonly DecodingServices: never },
    >(
      schema: S
    ) => Schema.decodeUnknownSync(codecFor(schema));

    return (
      tag: string,
      kind: Parameters<typeof readBaseline>[1],
      bytes: Uint8Array
    ): unknown => {
      const schemas = schemasFor(tag);

      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(schemas.success)(bytes);
        case "rejected":
          return { _tag: decode(schemas.error)(bytes)._tag };
        case "invalid-caller":
          return decode(InvalidCaller)(bytes);
        case "request-frame":
        case "exit-frame": {
          const parser = makeUnsafe();
          const midpoint = Math.floor(bytes.length / 2);
          const frames = [
            ...parser.decode(bytes.subarray(0, midpoint)),
            ...parser.decode(bytes.subarray(midpoint)),
          ];
          if (frames.length !== 1)
            throw new Error("Expected one baseline frame");
          const message = Schema.decodeUnknownSync(RpcMessage.EncodedSchema)(
            frames[0]
          );
          if (message._tag === "Request") {
            return {
              ...message,
              payload: decode(schemas.request)(message.payload),
            };
          }
          if (message._tag !== "Exit")
            throw new Error("Expected a baseline exit");
          const failure = Schema.Union([schemas.error, InvalidCaller]);
          const exit = decode(
            Schema.Exit(schemas.success, failure, Schema.Defect())
          )(message.exit);
          return {
            _tag: message._tag,
            requestId: message.requestId,
            exit: Exit.isSuccess(exit)
              ? { _tag: "Success", value: exit.value }
              : {
                  _tag: "Failure",
                  error: Option.getOrThrow(Cause.findErrorOption(exit.cause))
                    ._tag,
                },
          };
        }
      }
    };
  }).pipe(Effect.provide(RpcSerialization.layerSchemaBinary()))
);
