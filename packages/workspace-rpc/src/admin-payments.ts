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
 * Payment administration: the FIO settlement queues and manual refund
 * recording. Every call needs a current administrator grant.
 */
export class AdminPaymentsRpcs extends RpcGroup.make(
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
      Schema.Struct({ orderId: Schema.String, refundedAt: Instant })
    ),
    error: Schema.Union([FioRefundUnavailable, AdminPaymentsUnavailable]),
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext) {}
