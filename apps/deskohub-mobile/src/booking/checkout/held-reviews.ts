import type { CustomerOrderStatus } from "@deskohub/workspace-customer-api";
import { Option } from "effect";
import { Atom } from "effect/reactivity";
import type { BookingRequest, CheckoutRequest } from "./checkout-flow";
import type { CheckoutState, ReviewState } from "./checkout-state";

/** A held booking the customer left unpaid at its review. */
export interface HeldReview {
  readonly request: BookingRequest;
  readonly review: ReviewState;
}

type HeldReviews = ReadonlyMap<string, HeldReview>;

/**
 * The held bookings this app can still pay, by order, kept in the account's
 * memory only: an order's signed checkout is what allows paying it. A write
 * under way or sent for payment takes that order away, so a booking that may
 * be paying is never offered for payment again from here. So does its end.
 */
export const heldReviewsAtom = Atom.keepAlive(
  Atom.make<HeldReviews>(new Map())
);

/** The order `state` is for, once the server holds one. */
export const heldOrderOf = (state: CheckoutState): string | undefined => {
  switch (state._tag) {
    case "Review":
      return state.checkout.orderId;
    case "Uncertain":
      return heldOrderOf(state.resume);
    case "Paying":
    case "Done":
      return state.orderId;
    default:
      return undefined;
  }
};

const withoutOrder =
  (orderId: string | undefined) =>
  (held: HeldReviews): HeldReviews =>
    orderId !== undefined && held.has(orderId)
      ? new Map([...held].filter(([order]) => order !== orderId))
      : held;

/** `held` after the flow of `request` stepped from `before` to `after`. */
export const heldReviewsAfter =
  (request: CheckoutRequest, before: CheckoutState, after: CheckoutState) =>
  (held: HeldReviews): HeldReviews => {
    if (request._tag !== "Booking") return held;
    if (after._tag === "Review" && Option.isNone(after.pending)) {
      const { orderId } = after.checkout;
      // The clock steps the flow every second; the same review stays as it is.
      return held.get(orderId)?.review === after
        ? held
        : new Map(held).set(orderId, { request, review: after });
    }
    // A checkout that starts over names its order no longer.
    return withoutOrder(heldOrderOf(after) ?? heldOrderOf(before))(held);
  };

/** `held` once the server said that `orderId` is in `status`. */
export const heldReviewsOnceRead = (
  orderId: string,
  status: CustomerOrderStatus
) => withoutOrder(status === "created" ? undefined : orderId);
