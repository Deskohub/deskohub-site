import { Schema } from "effect";

export const AdministrationPaymentAttemptState = Schema.Literals([
  "created",
  "pending",
  "paid",
  "failed",
  "cancelled",
  "expired",
]);

export const AdministrationPaymentRefundState = Schema.Literals([
  "not_required",
  "required",
  "refunded",
]);
