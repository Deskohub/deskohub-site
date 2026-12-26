import { Data } from "effect";

/**
 * A checkout step that couldn't go on. It counts as a fault unless its cause
 * is a refusal; a step the customer can act on fails with `CheckoutRefused`.
 */
export class CheckoutError extends Data.TaggedError("CheckoutError")<{
  readonly code:
    | "checkout_failed"
    | "meeting_room_reservation_ended"
    | "office_reservation_ended"
    | "table_reservation_ended"
    | "cowork_reservation_ended"
    | "cowork_offer_replaced"
    | "entry_pack_unavailable"
    | "legal_consent_required"
    | "early_performance_consent_required";
  readonly message: string;
  readonly cause?: unknown;
}> {}

/**
 * A checkout step the customer can't take, such as paying for a day that has
 * ended or without a consent. It follows no failure, so it takes no cause.
 */
export class CheckoutRefused extends CheckoutError {
  constructor(refusal: Pick<CheckoutError, "code" | "message">) {
    super(refusal);
  }
}
