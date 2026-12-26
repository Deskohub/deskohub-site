/**
 * Why the customer's account can't withdraw, for reasons that asking again
 * doesn't change: they have to sign in again, or the account is being deleted.
 */
export type WithdrawalAccountError = "session-expired" | "deletion-requested";

/**
 * Whether asking for the quote again may help. The answer names its account
 * error beside the localized `serverError`, which older pages show by itself.
 * An answer without one, also from an older server, may be asked for again.
 */
export const canRetryQuote = (answer: {
  readonly serverError?: string | undefined;
}) => !("accountError" in answer) || answer.accountError === undefined;
