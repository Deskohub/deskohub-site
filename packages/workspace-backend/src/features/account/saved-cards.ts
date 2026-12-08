/**
 * A saved payment card as the account's billing section shows it: the Nexi
 * contract reference and masked display facts only.
 */
export type SavedCardView = {
  readonly contractId: string;
  /** The card circuit, such as `VISA` or `MC`. */
  readonly circuit?: string;
  /** Up to four trailing digits of the masked card number. */
  readonly suffix?: string;
};

/**
 * Where a card enrollment stands once Workspace has checked Nexi:
 *
 * - `confirmed`: Nexi created the card contract; the card is saved.
 * - `pending`: Nexi hasn't settled the verification yet.
 * - `cancelled` or `failed`: the verification ended without a card.
 * - `not_found`: no enrollment of this account has the order id.
 */
export type SavedCardEnrollmentOutcome =
  | "confirmed"
  | "pending"
  | "cancelled"
  | "failed"
  | "not_found";
