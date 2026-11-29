import { Schema } from "effect";
import { isEndedUnpaidPaymentState } from "../order/order";
import {
  type CheckoutSessionId,
  checkoutSessionIdSchema,
  type PaymentAttemptId,
  paymentAttemptIdSchema,
} from "./checkout-identifiers";

export const PayStateBindingSchema = Schema.Struct({
  checkoutSessionId: Schema.optional(checkoutSessionIdSchema),
  binding: Schema.optional(Schema.Literal("order")),
  retriedAttemptId: Schema.optional(paymentAttemptIdSchema),
});

export type PayStateBinding =
  | {
      readonly kind: "session";
      readonly checkoutSessionId: CheckoutSessionId;
    }
  | {
      readonly kind: "order";
      readonly retriedAttemptId: PaymentAttemptId;
    };

type PayStateBindingFields = Pick<
  typeof PayStateBindingSchema.Type,
  "binding" | "checkoutSessionId" | "retriedAttemptId"
>;

/**
 * The order a Pay state may pay, or `undefined` when it names neither a
 * session nor an order binding, or a contradictory one (such a state pays
 * nothing).
 */
export const getPayStateBinding = (
  state: PayStateBindingFields
): PayStateBinding | undefined => {
  if (state.binding === "order") {
    return state.checkoutSessionId === undefined &&
      state.retriedAttemptId !== undefined
      ? { kind: "order", retriedAttemptId: state.retriedAttemptId }
      : undefined;
  }
  return state.checkoutSessionId === undefined ||
    state.retriedAttemptId !== undefined
    ? undefined
    : { kind: "session", checkoutSessionId: state.checkoutSessionId };
};

/**
 * Why the state may no longer start the order's payment, or `undefined`
 * while it may. A session state stops once the order's payment ended
 * (`payment_ended`): paying again goes through a payment retry, which first
 * asks the provider whether the ended payment can still settle. An
 * order-bound state pays only while its order awaits that retry: no attempt
 * is active and the attempt it retries is still the order's newest
 * (`retried_attempt_replaced` otherwise), so a state from an earlier retry
 * never pays after a later one.
 */
export const findPayStateAttemptRefusal = (
  binding: PayStateBinding,
  order: {
    readonly activePaymentAttemptId: string | null;
    readonly paymentState: string;
  },
  newestAttemptId: string | null
): "payment_ended" | "retried_attempt_replaced" | undefined => {
  if (binding.kind === "session") {
    return isEndedUnpaidPaymentState(order.paymentState)
      ? "payment_ended"
      : undefined;
  }
  return order.activePaymentAttemptId === null &&
    newestAttemptId === binding.retriedAttemptId
    ? undefined
    : "retried_attempt_replaced";
};
