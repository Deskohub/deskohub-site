/** Non-production Nexi requests have more time to complete against the sandbox. */
export const getNexiRequestTimeoutMilliseconds = (stage: string | undefined) =>
  stage === "production" ? 5_000 : 30_000;
