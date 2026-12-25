import { AdministrationMoney } from "@deskohub/workspace-admin-api/money";
import {
  AdministrationPaymentAttemptState,
  AdministrationPaymentRefundState,
} from "@deskohub/workspace-admin-api/payment-attempts";
import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireAdministrator } from "./caller";

const Instant = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/)
);

const SettlementId = Schema.String.check(Schema.isUUID());

/** A FIO bank movement the settlement ledger recorded, as staff see it. */
export const FioStaffSettlement = Schema.Struct({
  id: Schema.String,
  orderId: Schema.NullOr(Schema.String),
  paymentAttemptId: Schema.NullOr(Schema.String),
  accountKey: Schema.String,
  movementId: Schema.String,
  variableSymbol: Schema.NullOr(Schema.String),
  amountValue: Schema.NullOr(Schema.Number),
  currency: Schema.String,
  decimalAmount: Schema.NullOr(Schema.String),
  bookingDate: Schema.String,
  observedAt: Instant,
  disposition: Schema.Literals([
    "discrepancy",
    "winner",
    "recovery_pending",
    "review_required",
    "refund_required",
    "refunded",
  ]),
  discrepancyReason: Schema.NullOr(
    Schema.Literals([
      "reference_absent",
      "reference_invalid",
      "reference_unmatched",
      "non_credit",
      "amount_mismatch",
      "currency_mismatch",
    ])
  ),
  refundedAt: Schema.NullOr(Instant),
  refundTargetValue: Schema.NullOr(Schema.Number),
  /** Staff can record that they sent the transfer back. */
  canRecordRefund: Schema.optionalKey(Schema.Boolean),
  /** What the transfer's order bought. */
  orderKind: Schema.optionalKey(
    Schema.NullOr(Schema.Literals(["reservation", "pass-purchase"]))
  ),
  /** Its late-payment recovery left the Dotypos bookings to be checked. */
  recoveryNeededReview: Schema.optionalKey(Schema.Boolean),
});

export const FioOrderMovementsRequest = Schema.Struct({
  orderId: Schema.String,
});

export const FioSettlementQueueRequest = Schema.Struct({
  kind: Schema.Literals(["unmatched", "refund_required"]),
  beforeId: Schema.optionalKey(SettlementId),
});

export const FioManualRefundRequest = Schema.Struct({
  settlementId: SettlementId,
});

/** A Nexi payment operation as Nexi reports it. */
export const NexiStaffOperation = Schema.Struct({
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

/** A Nexi order as Nexi reports it. */
export const NexiStaffOrder = Schema.Struct({
  orderId: Schema.String,
  amount: Schema.optional(Schema.String),
  currency: Schema.optional(Schema.String),
  authorizedAmount: Schema.optional(Schema.String),
  capturedAmount: Schema.optional(Schema.String),
  lastOperationTime: Schema.optional(Schema.String),
  lastOperationType: Schema.optional(Schema.String),
  operations: Schema.Array(NexiStaffOperation),
});

/** The local payment attempt behind a Nexi order, as staff see it. */
const staffOrderPayment = {
  paymentAttemptId: Schema.String,
  state: AdministrationPaymentAttemptState,
  refundState: AdministrationPaymentRefundState,
  /** The hold cleanup gave up on the payment after the local payment window. */
  abandoned: Schema.optionalKey(Schema.Boolean),
  failureCode: Schema.NullOr(Schema.String),
  amount: AdministrationMoney,
  refundTarget: Schema.NullOr(AdministrationMoney),
  refundedAmount: Schema.NullOr(AdministrationMoney),
  refundedAt: Schema.NullOr(Schema.String),
  attemptCreatedAt: Schema.String,
  providerOrderCreatedAt: Schema.NullOr(Schema.String),
  providerOrderCreatedAtEstimated: Schema.Boolean,
  updatedAt: Schema.String,
};

/** The payment attempt of a reservation's order. */
export const StaffOrderLink = Schema.Struct({
  ...staffOrderPayment,
  reservationId: Schema.String,
  stateLabel: Schema.String,
});

/** The payment attempt of a pass's order. */
export const StaffPassOrderLink = Schema.Struct({
  ...staffOrderPayment,
  passId: Schema.String,
  statusLabel: Schema.String,
});

/** A Nexi order with what Nexi and the local ledger know about it. */
export const StaffOrder = Schema.Struct({
  orderId: Schema.String,
  provider: Schema.NullOr(NexiStaffOrder),
  providerAvailable: Schema.Boolean,
  providerStatus: Schema.Literals([
    "available",
    "not_found",
    "not_returned",
    "unavailable",
  ]),
  link: Schema.NullOr(StaffOrderLink),
  /** Absent from a backend that predates pass orders in this list. */
  passLink: Schema.optionalKey(Schema.NullOr(StaffPassOrderLink)),
});

/** Absent from a backend that predates pass orders in these lists. */
const linkedPassId = Schema.optionalKey(Schema.NullOr(Schema.String));

/** A Nexi operation and the reservation or pass its order belongs to, if any. */
export const StaffOperation = Schema.Struct({
  ...NexiStaffOperation.fields,
  linkedReservationId: Schema.NullOr(Schema.String),
  linkedPassId,
});

const PaymentListRange = {
  fromTime: Schema.optionalKey(Schema.String),
  toTime: Schema.optionalKey(Schema.String),
  maxRecords: Schema.optionalKey(Schema.Number),
};

export const StaffOrderListRequest = Schema.Struct(PaymentListRange);

export const StaffOperationListRequest = Schema.Struct({
  ...PaymentListRange,
  channel: Schema.optionalKey(Schema.String),
  operationType: Schema.optionalKey(Schema.String),
});

export const StaffOrderRequest = Schema.Struct({
  orderId: Schema.String,
});

export const StaffOperationRequest = Schema.Struct({
  operationId: Schema.String,
});

/** The settlement isn't waiting for a refund, or doesn't exist. */
export class FioRefundUnavailable extends Schema.TaggedError<FioRefundUnavailable>()(
  "FioRefundUnavailable",
  {}
) {}

/** The settlement ledger couldn't be read or changed. */
export class AdminPaymentsUnavailable extends Schema.TaggedError<AdminPaymentsUnavailable>()(
  "AdminPaymentsUnavailable",
  {}
) {}

/**
 * Payment administration: Nexi orders and operations, the FIO settlement
 * queues, and manual refund recording. Every call needs a current administrator grant.
 */
export class AdminPaymentsRpcs extends RpcGroup.make(
  Rpc.make("AdminPayments.listOrders", {
    payload: StaffOrderListRequest,
    success: Schema.Struct({
      items: Schema.Array(StaffOrder),
      providerAvailable: Schema.Boolean,
      truncated: Schema.Boolean,
    }),
    error: AdminPaymentsUnavailable,
  }),
  Rpc.make("AdminPayments.loadOrder", {
    payload: StaffOrderRequest,
    success: StaffOrder,
    error: AdminPaymentsUnavailable,
  }),
  Rpc.make("AdminPayments.listOperations", {
    payload: StaffOperationListRequest,
    success: Schema.Struct({
      items: Schema.Array(StaffOperation),
      providerAvailable: Schema.Boolean,
      truncated: Schema.Boolean,
    }),
    error: AdminPaymentsUnavailable,
  }),
  Rpc.make("AdminPayments.loadOperation", {
    payload: StaffOperationRequest,
    success: Schema.Struct({
      operationId: Schema.String,
      operation: Schema.NullOr(NexiStaffOperation),
      providerAvailable: Schema.Boolean,
      providerStatus: Schema.Literals([
        "available",
        "not_found",
        "unavailable",
      ]),
      linkedReservationId: Schema.NullOr(Schema.String),
      linkedPassId,
    }),
    error: AdminPaymentsUnavailable,
  }),
  Rpc.make("AdminPayments.listFioOrderMovements", {
    payload: FioOrderMovementsRequest,
    success: Schema.Array(FioStaffSettlement),
    error: AdminPaymentsUnavailable,
  }),
  Rpc.make("AdminPayments.listFioSettlementQueue", {
    payload: FioSettlementQueueRequest,
    success: Schema.Array(FioStaffSettlement),
    error: AdminPaymentsUnavailable,
  }),
  Rpc.make("AdminPayments.recordFioManualRefund", {
    payload: FioManualRefundRequest,
    success: Mutation(
      Schema.Struct({
        /** Absent for a transfer that belongs to no order. */
        orderId: Schema.optionalKey(Schema.String),
        refundedAt: Instant,
      })
    ),
    error: Schema.Union([FioRefundUnavailable, AdminPaymentsUnavailable]),
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
