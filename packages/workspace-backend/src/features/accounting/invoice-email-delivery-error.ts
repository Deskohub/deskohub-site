import { Data } from "effect";

/** Why an invoice email, or a cancellation notice, was not delivered. */
export class InvoiceEmailDeliveryError extends Data.TaggedError(
  "InvoiceEmailDeliveryError"
)<{
  readonly code:
    | "delivery_recipient_unavailable"
    | "delivery_in_progress"
    /**
     * The provider accepted this email before, with other content, so it
     * refused the repeat. The recipient most likely has the earlier one.
     */
    | "email_already_accepted"
    | "email_delivery_failed"
    | "invoice_cancelled"
    | "invoice_load_failed"
    | "pdf_render_failed"
    | "persistence_failed";
  readonly paymentAttemptId: string;
  readonly message: string;
  readonly customerDelivered?: boolean;
  readonly cause?: unknown;
}> {}
