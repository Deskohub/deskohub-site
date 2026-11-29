import { Schema } from "effect";

export const checkoutUnavailableReasonSchema = Schema.Literals([
  "missing_checkout_session",
  "missing_reservation",
  "not_current",
  "retried_attempt_replaced",
  "payment_ended",
  "not_held",
  "expired",
  "missing_dotypos_reservation",
  "dotypos_not_pending",
]).annotate({
  identifier: "CheckoutUnavailableReason",
  description: "Why a Pay state's order can't be paid now.",
});

export type CheckoutUnavailableReason =
  typeof checkoutUnavailableReasonSchema.Type;
