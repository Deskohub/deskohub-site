import {
  reportAnswer,
  reportVerdict,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import type { InvoiceEmailDeliveryError } from "./invoice-email-delivery-error";

/**
 * What sending the emails an invoice still owes achieved. The customer's
 * email decides; the internal copy decides only when the customer's wasn't
 * owed. `still_sending` is an email this request couldn't deliver, but a
 * scheduled run still sends.
 */
export type OwedInvoiceEmails =
  | "delivered"
  | "none_owed"
  | "not_delivered"
  | "still_sending";

/** What a delivery achieved that failed for one of its emails. */
export const owedEmailsAfterFailure = ({
  customerDelivered,
}: Pick<InvoiceEmailDeliveryError, "customerDelivered">): OwedInvoiceEmails =>
  customerDelivered ? "delivered" : "not_delivered";

/** What a delivery achieved that sent every email it could claim. */
export const owedEmailsAfterDelivery = (delivery: {
  readonly changed: boolean;
  readonly needsAttention: boolean;
}): OwedInvoiceEmails => {
  if (delivery.changed) return "delivered";
  return delivery.needsAttention ? "not_delivered" : "none_owed";
};

/**
 * Combines owed-email outcomes across multiple corrective notices or
 * invoice-plus-credit-note retries in one request. Any delivered email makes
 * the request `"delivered"`; otherwise pending work outranks failure, and
 * failure outranks `"none_owed"`.
 */
export const mergeOwedInvoiceEmails = (
  outcomes: readonly OwedInvoiceEmails[]
): OwedInvoiceEmails => {
  if (outcomes.includes("delivered")) return "delivered";
  if (outcomes.includes("still_sending")) return "still_sending";
  if (outcomes.includes("not_delivered")) return "not_delivered";
  return "none_owed";
};

/** Reports a request that sent, or tried to send, what an invoice owed. */
export const reportOwedEmails = (emails: OwedInvoiceEmails) =>
  reportAnswer(emails, {
    delivered: "changed",
    none_owed: "unchanged",
    not_delivered: { failed: "InvoiceEmailNotDelivered" },
    still_sending: "pending",
  });

/** {@link reportOwedEmails} for a request that fails with the delivery's error. */
export const reportOwedEmailsFailure = (emails: OwedInvoiceEmails) =>
  emails === "delivered"
    ? reportVerdict("changed-then-failed")
    : reportOwedEmails(emails);
