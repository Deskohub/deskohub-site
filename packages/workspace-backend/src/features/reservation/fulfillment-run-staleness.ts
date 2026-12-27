/** How long a `processing` fulfillment run stays its claimant's without progress. */
export const PAID_FULFILLMENT_PROCESSING_RETRY_AFTER_MS = 60 * 1000;

/**
 * A `processing` run last updated at or before this instant has stalled or
 * crashed: another run may claim it, and a customer's withdrawal no longer
 * waits for it.
 */
export const staleProcessingCutoff = (now = Temporal.Now.instant()) =>
  now.subtract({ milliseconds: PAID_FULFILLMENT_PROCESSING_RETRY_AFTER_MS });
