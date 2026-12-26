import { Effect, Option } from "effect";
import type { SignedPayState } from "./pay-state";
import { type OpenCheckout, PayableCheckout } from "./payable-checkout.service";

/**
 * Whether the order's payment has started and not ended, or has settled: its
 * price, codes and referral can no longer change. An order whose last attempt
 * failed, was cancelled or expired may still be repriced before a retry.
 */
const hasPaymentInProgress = (order: { readonly paymentState: string }) =>
  order.paymentState === "pending" || order.paymentState === "paid";

/**
 * The opened checkout while its order is payable and no payment is pending
 * or paid; none once a payment is in progress. An order that can't be paid
 * fails.
 */
export const requirePayableBeforePayment = Effect.fnUntraced(function* (
  state: SignedPayState
) {
  const payableCheckout = yield* PayableCheckout;
  const checkout = yield* payableCheckout.reconfirm(state);
  return hasPaymentInProgress(checkout.reservation)
    ? Option.none<OpenCheckout>()
    : Option.some(checkout);
});

/**
 * Prices a Pay state's order for a code change between two live guards that
 * its order is payable and no payment attempt has started, so a payment that
 * starts meanwhile discards the price. None when a payment is in progress;
 * the checkout is the first guard's. Discount and referral codes both price
 * here; a `price` that fails skips the second guard.
 */
export const priceBetweenPayableGuards = <A, E, R>(
  state: SignedPayState,
  price: (checkout: OpenCheckout) => Effect.Effect<A, E, R>
) =>
  Effect.gen(function* () {
    const checkout = yield* requirePayableBeforePayment(state);
    if (Option.isNone(checkout)) return Option.none();

    const priced = yield* price(checkout.value);
    const current = yield* requirePayableBeforePayment(state);
    if (Option.isNone(current)) return Option.none();

    return Option.some({ checkout: checkout.value, priced });
  });
