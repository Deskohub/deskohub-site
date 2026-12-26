export const reservationHoldTtlMilliseconds = 10 * 60 * 1000;

export const getReservationHoldExpiresAt = (now: Temporal.Instant) =>
  now.add({ milliseconds: reservationHoldTtlMilliseconds });

/**
 * How long a booking may still appear in Dotypos after the reply to its
 * request was lost. Without one by then, the request is taken as never made.
 */
export const unconfirmedHoldCreationLifetime = { hours: 24 } as const;

/**
 * How long past its deadline a hold whose cancellation failed waits before the
 * nightly sweep tries again. The queued cleanup's own retries are over by then.
 */
export const failedHoldReleaseRetryAfter = { hours: 24 } as const;
