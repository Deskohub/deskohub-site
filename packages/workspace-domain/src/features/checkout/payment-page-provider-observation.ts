/**
 * What the provider's order says about an attempt's stored payment page.
 * Nexi has no "payable" field and offers no way to cancel an unpaid page, so
 * this is an observation, not a guarantee:
 *
 * - `no_activity`: the order has no operation and no authorized or captured
 *   amount. Nothing has paid, refused or cancelled it yet, so its page may
 *   still take a payment.
 * - `activity`: Nexi recorded an operation: a payment under way or done, a
 *   refusal, or the cancellation Nexi records when it ends an abandoned
 *   page. The page no longer takes a new payment.
 * - `unknown`: the provider could not be asked in time, or the attempt has
 *   no provider order.
 */
export type PaymentPageProviderObservation =
  | "no_activity"
  | "activity"
  | "unknown"
  | "inactive";
