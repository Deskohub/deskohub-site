import { Schema } from "effect";

export const AdministrationWithdrawalSettlement = Schema.Literals([
  "settled",
  "in_progress",
  "needs_attention",
]);

export const AdministrationWithdrawalStep = Schema.Struct({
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

/** `in_progress` means this attempt could not acquire or keep the claim. */
export const AdministrationWithdrawalRetryOutcome = Schema.Literals([
  "settled",
  "failed",
  "already_settled",
  "in_progress",
]);
