import type { InvoiceDeliverySummary } from "./invoice-email-delivery";

/** How far an invoice's emails got, as staff see and filter it. */
export type InvoiceDeliveryProgress = "needs_attention" | "sending" | "sent";

type EmailStatus = InvoiceDeliverySummary["customer"] | "not_owed";

type DeliveredInvoice = {
  readonly needsAttention: boolean;
  readonly delivery: Readonly<Record<"customer" | "internal", EmailStatus>>;
  readonly cancellation: {
    readonly notices: Readonly<Record<"customer" | "internal", EmailStatus>>;
  } | null;
};

/**
 * The invoice email's progress, or a cancelled invoice's notices: its own
 * email no longer matters, and a notice not owed counts as sent.
 */
export const getInvoiceDeliveryProgress = ({
  cancellation,
  delivery,
  needsAttention,
}: DeliveredInvoice): InvoiceDeliveryProgress => {
  if (needsAttention) return "needs_attention";
  const { customer, internal } = cancellation?.notices ?? delivery;
  return [customer, internal].every(
    (status) => status === "accepted" || status === "not_owed"
  )
    ? "sent"
    : "sending";
};
