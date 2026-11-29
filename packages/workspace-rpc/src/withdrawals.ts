import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { AccountAccessRefused } from "./account";
import { Mutation } from "./cache-tags";
import { CallerContext, RequireCustomer } from "./caller";

/** The withdrawal ledger or a contract couldn't be read or written. */
export class WithdrawalUnavailable extends Schema.TaggedError<WithdrawalUnavailable>()(
  "WithdrawalUnavailable",
  {}
) {}

const orderId = Schema.String.check(Schema.isUUID());

export const WithdrawalContract = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("reservation"),
    id: Schema.NonEmptyString,
  }),
  Schema.Struct({
    kind: Schema.Literals(["entry-pack", "unlimited-pass"]),
    id: orderId,
  }),
]);

const Money = Schema.Struct({
  value: Schema.Int,
  exponent: Schema.Int,
  currency: Schema.String,
});

const RefundBasis = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("full") }),
  Schema.Struct({
    kind: Schema.Literal("partial"),
    unit: Schema.Literals(["day", "hour", "entry"]),
    unstarted: Schema.Int,
    total: Schema.Int,
  }),
]);

const Refusal = Schema.Literals([
  "not_withdrawable",
  "business_purpose",
  "period_ended",
  "performance_started",
  "not_found",
  "already_withdrawn",
]);

/** A quote with its instant as an ISO string. */
const Quote = Schema.Struct({
  contractId: Schema.String,
  contractLabel: Schema.String,
  customerName: Schema.NullOr(Schema.String),
  receiptEmail: Schema.String,
  paidAmount: Money,
  refundAmount: Money,
  refundBasis: RefundBasis,
  refundTermsKey: Schema.String,
  periodEndsAt: Schema.String,
});

const Receipt = Schema.Struct({
  withdrawalId: Schema.String,
  submittedAt: Schema.String,
  refundAmount: Money,
  receiptEmail: Schema.String,
});

export const WithdrawalQuoteRequest = Schema.Struct({
  contract: WithdrawalContract,
});

export const WithdrawalQuoteOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literal("available"), quote: Quote }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Refusal }),
]);

export const WithdrawalRecordRequest = Schema.Struct({
  contract: WithdrawalContract,
  refundTermsKey: Schema.optionalKey(Schema.String),
  customerName: Schema.optionalKey(Schema.String),
});

/**
 * `recorded` is true only for the submission that recorded the withdrawal:
 * the website then settles it (receipt, operator notice, cancellation).
 */
export const WithdrawalRecordOutcome = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("withdrawn"),
    recorded: Schema.Boolean,
    receipt: Receipt,
  }),
  Schema.Struct({ status: Schema.Literal("refund_changed"), quote: Quote }),
  Schema.Struct({ status: Schema.Literal("refused"), reason: Refusal }),
  Schema.Struct({ status: Schema.Literal("name_required") }),
]);

export class WithdrawalRpcs extends RpcGroup.make(
  Rpc.make("Withdrawals.quote", {
    payload: WithdrawalQuoteRequest,
    success: WithdrawalQuoteOutcome,
    error: Schema.Union([AccountAccessRefused, WithdrawalUnavailable]),
  }).middleware(RequireCustomer),
  Rpc.make("Withdrawals.record", {
    payload: WithdrawalRecordRequest,
    success: Mutation(WithdrawalRecordOutcome),
    error: Schema.Union([AccountAccessRefused, WithdrawalUnavailable]),
  }).middleware(RequireCustomer)
).middleware(CallerContext) {}
