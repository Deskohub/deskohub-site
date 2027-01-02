export const latePaymentRecoveryMaxExecutionSeconds = 5 * 60;
/** How long a run may hold a recovery before another run takes it over. */
export const recoveryClaimTimeout = () =>
  Temporal.Duration.from({
    seconds: latePaymentRecoveryMaxExecutionSeconds + 60,
  });
