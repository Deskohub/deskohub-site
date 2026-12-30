export const paymentAttemptStates = [
  "created",
  "pending",
  "paid",
  "failed",
  "cancelled",
  "expired",
] as const;

export type PaymentAttemptState = (typeof paymentAttemptStates)[number];

/**
 * `required` marks a paid provider attempt whose money must go back to the
 * customer. `refunded` records that the provider reported a successful refund of the
 * attempt's order, whether full or partial.
 */
export const paymentRefundStates = [
  "not_required",
  "required",
  "refunded",
] as const;

export type PaymentRefundState = (typeof paymentRefundStates)[number];

/**
 * Where `payment_attempts.refunded_at` came from:
 * - `provider`: a timestamp reported by the payment provider itself;
 * - `recorded`: the time Workspace polled/recorded the refund because the
 *   provider omitted or sent an unparseable timestamp.
 */
export const paymentRefundTimestampSources = ["provider", "recorded"] as const;

export type PaymentRefundTimestampSource =
  (typeof paymentRefundTimestampSources)[number];

export const externalPaymentProviders = ["nexi", "mock", "fio"] as const;

export const paymentProviders = [
  ...externalPaymentProviders,
  "internal",
] as const;
