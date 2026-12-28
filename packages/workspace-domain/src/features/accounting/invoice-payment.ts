import { Data } from "effect";
import type { PlainDate } from "../../shared/utils/temporal";
import type { InvoiceId } from "./manual-invoice";

/**
 * A payment an administrator recorded for a manual invoice that was issued
 * unpaid. The issued document never changes, so this stands beside it. It
 * carries no actor, so customer reads can hold it.
 */
export interface RecordedInvoicePayment {
  readonly paidOn: PlainDate;
}

export class InvoicePaymentError extends Data.TaggedError(
  "InvoicePaymentError"
)<{
  /**
   * `already_paid`: issued as paid, or recorded as paid on another date.
   * `payment_not_requested`: its total asks for no payment.
   */
  readonly code:
    | "not_found"
    | "cancelled"
    | "already_paid"
    | "payment_not_requested"
    | "payment_date_in_future";
  readonly invoiceId: InvoiceId;
  readonly message: string;
}> {}
