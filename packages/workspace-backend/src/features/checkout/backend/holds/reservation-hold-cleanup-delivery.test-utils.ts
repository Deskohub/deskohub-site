import {
  cleanUpScheduledHold,
  unlessPastCleanupDeadline,
} from "./reservation-hold-cleanup-queue.service";

/** Handles a queued cleanup as received at `receivedAt`, as the queue consumer does. */
export const deliverScheduledHoldCleanup = (
  payload: Parameters<typeof cleanUpScheduledHold>[0],
  receivedAt: Temporal.Instant
) =>
  unlessPastCleanupDeadline(
    payload,
    receivedAt,
    cleanUpScheduledHold(payload, receivedAt)
  );
