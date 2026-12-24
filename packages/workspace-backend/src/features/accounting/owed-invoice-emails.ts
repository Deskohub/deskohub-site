import {
  reportAnswer,
  reportVerdict,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import type { InvoiceEmailDeliveryError } from "./invoice-email-delivery-error";

/**
 * What sending the emails an invoice still owes achieved. The customer's
 * email decides; the internal copy decides only when the customer's wasn't
 * owed.
 */
export type OwedInvoiceEmails = "delivered" | "none_owed" | "not_delivered";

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

const notDelivered = { failed: "InvoiceEmailNotDelivered" } as const;

/** Reports a request that sent, or tried to send, what an invoice owed. */
export const reportOwedEmails = (emails: OwedInvoiceEmails) =>
  reportAnswer(emails, {
    delivered: "changed",
    none_owed: "unchanged",
    not_delivered: notDelivered,
  });

/** {@link reportOwedEmails} for a request that fails with the delivery's error. */
export const reportOwedEmailsFailure = (error: InvoiceEmailDeliveryError) =>
  reportVerdict(
    owedEmailsAfterFailure(error) === "delivered"
      ? "changed-then-failed"
      : notDelivered
  );
