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

/**
 * Why Nexi still holds money of a payment that ended unpaid. `not_captured`:
 * Nexi holds the money without charging it. `mismatch`: what Nexi reports
 * differs from the payment Workspace asked for, such as its amount.
 * `partly_refunded`: Nexi returned only part of it. A closed list to released
 * readers, which reject the whole record for a problem they don't know.
 */
export const AdministrationUnsettledPaymentProblem = Schema.Literals([
  "not_captured",
  "mismatch",
  "partly_refunded",
]);

/**
 * What Nexi answered about an order. `not_returned`: Nexi's list, which is
 * all that was read, leaves it out.
 */
export const AdministrationOrderProviderStatus = Schema.Literals([
  "available",
  "not_found",
  "not_returned",
  "unavailable",
]);

/** What Nexi answered about an operation. */
export const AdministrationOperationProviderStatus = Schema.Literals([
  "available",
  "not_found",
  "unavailable",
]);
