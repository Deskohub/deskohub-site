import type { DotyposCustomerId } from "@deskohub/dotypos";
import { Order } from "effect";

/**
 * The mailbox an email address stands for: customers whose addresses differ
 * only in case or surrounding spaces share one. Addresses that differ in
 * anything else, a plus tag included, are different mailboxes.
 */
export const campaignMailboxOf = (email: string) => email.trim().toLowerCase();

export const byCustomerId = Order.mapInput(
  Order.String,
  ({ dotyposCustomerId }: { readonly dotyposCustomerId: DotyposCustomerId }) =>
    dotyposCustomerId
);

/**
 * Which of the customers sharing a mailbox a campaign prefers to mail: the
 * one who reserved most recently, then the lowest customer ID, so the same
 * audience always mails the same record.
 */
export const byRecipientPreference = Order.combine(
  Order.flip(
    Order.mapInput(
      Order.Number,
      (candidate: { readonly latestReservationAt: Temporal.Instant | null }) =>
        candidate.latestReservationAt?.epochMilliseconds ??
        Number.NEGATIVE_INFINITY
    )
  ),
  byCustomerId
);
