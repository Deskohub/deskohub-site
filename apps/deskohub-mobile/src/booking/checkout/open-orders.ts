import type {
  CustomerOrderStatus,
  CustomerReservationStatus,
  CustomerReservationSummary,
} from "@deskohub/workspace-customer-api";
import { Data, Option } from "effect";
import { Atom } from "effect/reactivity";
import type { BookingRequest, CheckoutRequest } from "./checkout-flow";
import {
  CheckoutCommand,
  type CheckoutState,
  type ReviewState,
} from "./checkout-state";

/** What the server said of a sent order; `pending` until it knows. */
type SentStatus = Exclude<CustomerReservationStatus, "cancelled">;

/**
 * An order this app's checkout made or paid, until the server has settled it:
 * - `Held`: not paid. `review` is the signed checkout that alone allows
 *   paying it; none while a write that may replace it is under way.
 * - `Sent`: its submission may have reached the server, which may be taking
 *   its payment: no screen offers to pay it. `status` is only ever the
 *   server's word.
 * - `Ended`: the server said it ended unbooked. Only paying it again, or a
 *   read asked for after that, can say otherwise.
 *
 * `attempt` names the checkout that started it. Every state of that order
 * keeps it; paying the order again starts another.
 */
export type OpenOrder = Data.TaggedEnum<{
  Held: {
    readonly attempt: symbol;
    readonly request: BookingRequest;
    readonly holdExpiresAt: string;
    readonly review: Option.Option<ReviewState>;
  };
  Sent: {
    readonly attempt: symbol;
    readonly request: CheckoutRequest;
    /** The flow that sent it, which alone may resend the same submission. */
    readonly sentBy: symbol | undefined;
    readonly status: SentStatus;
    /** The account's list had this outcome, so once it drops it, it's gone. */
    readonly listed?: true;
  };
  Ended: { readonly attempt: symbol; readonly request: CheckoutRequest };
}>;
export const OpenOrder = Data.taggedEnum<OpenOrder>();

export type OpenOrders = ReadonlyMap<string, OpenOrder>;

/**
 * The account's open orders by ID. It outlives every checkout screen, so My
 * bookings reaches an order before the server's list has it, an unpaid one can
 * be paid later, and coming back to a sent one (Back and Forward, a second
 * tap, another tab) finds its payment instead of a Pay button.
 *
 * Memory is enough: an order can be paid only with its signed checkout, kept
 * in memory too, and the server starts no second payment for an order.
 */
export const openOrdersAtom = Atom.keepAlive(Atom.make<OpenOrders>(new Map()));

const withOrder =
  (orderId: string, order: OpenOrder | undefined) =>
  (orders: OpenOrders): OpenOrders => {
    if (orders.get(orderId) === order) return orders;
    const next = new Map(orders);
    if (order === undefined) next.delete(orderId);
    else next.set(orderId, order);
    return next;
  };

export const withoutOrder = (orderId: string) => withOrder(orderId, undefined);

/** Without the unpaid orders whose hold ended by `now`, the server's time. */
const withoutEndedHolds =
  (now: number) =>
  (orders: OpenOrders): OpenOrders => {
    const kept = [...orders].filter(
      ([, order]) =>
        !(
          OpenOrder.$is("Held")(order) && Date.parse(order.holdExpiresAt) <= now
        )
    );
    return kept.length === orders.size ? orders : new Map(kept);
  };

/** The review `state` shows or returns to, of the order the server holds. */
const reviewOf = (state: CheckoutState): ReviewState | undefined => {
  switch (state._tag) {
    case "Review":
      return state;
    case "Uncertain":
      return reviewOf(state.resume);
    case "Paying":
      return state.review;
    default:
      return undefined;
  }
};

/** The order `state` is for, once the server holds one. */
export const orderOfState = (state: CheckoutState): string | undefined =>
  state._tag === "Done" ? state.orderId : reviewOf(state)?.checkout.orderId;

const submits = CheckoutCommand.$is("SubmitCheckout");

/** `orders` after the checkout `flow` stepped from `before` to `after` at `now`. */
export const ordersAfterStep = (
  flow: { readonly id: symbol; readonly request: CheckoutRequest },
  before: CheckoutState,
  after: CheckoutState,
  now: number
) => {
  const moved = (orders: OpenOrders): OpenOrders => {
    // The clock steps a flow every second, mostly without a change.
    if (before === after || after._tag === "Done") return orders;
    const review = reviewOf(after);
    if (review === undefined) {
      const left = orderOfState(before);
      return left === undefined ? orders : withoutOrder(left)(orders);
    }
    const { request } = flow;
    const { orderId, holdExpiresAt } = review.checkout;
    const known = orders.get(orderId);
    if (known?._tag === "Ended") return orders;
    // A review opened again goes on with its order's attempt. Paying again
    // forgot the order first (`retryPaymentAtom`), so that starts a new one.
    const attempt = known?.attempt ?? flow.id;
    if (Option.exists(review.pending, submits)) {
      return known?._tag === "Sent"
        ? orders
        : withOrder(
            orderId,
            OpenOrder.Sent({
              attempt,
              request,
              sentBy: flow.id,
              status: "pending",
            })
          )(orders);
    }
    // An order paid again is on the account's list already.
    if (request._tag === "PaymentRetry") return withoutOrder(orderId)(orders);
    return withOrder(
      orderId,
      OpenOrder.Held({
        attempt,
        request,
        holdExpiresAt,
        review: Option.isNone(review.pending)
          ? Option.some(review)
          : Option.none(),
      })
    )(orders);
  };
  return (orders: OpenOrders) => withoutEndedHolds(now)(moved(orders));
};

/** The order another flow sent, when `request` or `orderId` names it. */
export const orderSentElsewhere = (
  orders: OpenOrders,
  flow: {
    readonly id: symbol;
    readonly request: CheckoutRequest;
    readonly orderId: string | undefined;
  }
): string | undefined =>
  [...orders].find(
    ([orderId, order]) =>
      order._tag === "Sent" &&
      order.sentBy !== flow.id &&
      (orderId === flow.orderId || order.request === flow.request)
  )?.[0];

/** The statuses of an order that ended without a booking. */
export const endedUnbooked: ReadonlySet<CustomerOrderStatus> = new Set([
  "payment_failed",
  "expired",
  "cancelled",
]);

/**
 * `order` once the server has a payment of it, or its booking; `listed` once
 * the account's list says so. A server that doesn't know yet takes back
 * nothing it said before.
 */
const paid = (
  order: OpenOrder,
  status: SentStatus,
  listed = order._tag === "Sent" ? order.listed : undefined
): OpenOrder =>
  (order._tag === "Sent" &&
    order.status === status &&
    order.listed === listed) ||
  (status === "pending" && order._tag !== "Held")
    ? order
    : OpenOrder.Sent({
        attempt: order.attempt,
        request: order.request,
        sentBy: order._tag === "Sent" ? order.sentBy : undefined,
        status,
        ...(listed && { listed }),
      });

/** `order` once the server says that it ended unbooked. */
const ended = (order: OpenOrder): OpenOrder =>
  order._tag === "Ended"
    ? order
    : OpenOrder.Ended({ attempt: order.attempt, request: order.request });

/** Whether the server said how `order` came out. */
const hasOutcome = (order: OpenOrder) =>
  order._tag === "Ended" ||
  (order._tag === "Sent" && order.status !== "pending");

/**
 * What the server says of the open orders, with the orders as they were when
 * it was asked and its time now.
 */
export interface OrdersAnswer {
  readonly asked: OpenOrders;
  readonly now: number;
  /**
   * The order as the answer leaves it; none once it is settled. `overtaken`:
   * another read brought its outcome since this one was asked, which only an
   * end replaces.
   */
  readonly settle: (
    order: OpenOrder,
    orderId: string,
    overtaken: boolean
  ) => OpenOrder | undefined;
}

/**
 * The one place a read settles open orders. A read asked before the order's
 * attempt began says nothing of it, and an order the list never had an outcome
 * for stays: its missing row proves no end. Only its time, by the server's clock, ends an
 * unpaid hold without an answer.
 */
export const ordersAfterAnswer =
  ({ asked, now, settle }: OrdersAnswer) =>
  (orders: OpenOrders): OpenOrders =>
    withoutEndedHolds(now)(
      [...orders].reduce((next, [orderId, order]) => {
        const before = asked.get(orderId);
        if (before?.attempt !== order.attempt) return next;
        const overtaken = before !== order && hasOutcome(order);
        return withOrder(orderId, settle(order, orderId, overtaken))(next);
      }, orders)
    );

const statusOfSent = (status: CustomerOrderStatus): SentStatus => {
  switch (status) {
    case "fulfilled":
    // The booking is confirmed; only its access details are on their way.
    case "paid_awaiting_delivery":
    case "paid_delivery_delayed":
      return "confirmed";
    case "fulfillment_failed":
      return "requires-attention";
    default:
      return "pending";
  }
};

/**
 * An order's own status. What it says stays until the list says it too, as
 * the list on screen may be older.
 */
export const settledByStatus =
  (answered: string, status: CustomerOrderStatus): OrdersAnswer["settle"] =>
  (order, orderId, overtaken) => {
    if (orderId !== answered || status === "created") return order;
    if (endedUnbooked.has(status)) return ended(order);
    return overtaken ? order : paid(order, statusOfSent(status));
  };

/**
 * The account's list. An order it has an outcome for stays known with that
 * outcome, so a read asked before it can still end the order, and going back
 * to its checkout finds the booking.
 */
export const settledByHistory = (
  rows: ReadonlyArray<Pick<CustomerReservationSummary, "orderId" | "status">>
): OrdersAnswer["settle"] => {
  const statuses = new Map<string | undefined, CustomerReservationStatus>(
    rows.map((row) => [row.orderId, row.status])
  );
  return (order, orderId, overtaken) => {
    const status = statuses.get(orderId);
    if (status === "cancelled") return ended(order);
    if (overtaken || status === "pending") return order;
    if (status !== undefined) return paid(order, status, true);
    return order._tag === "Ended" || (order._tag === "Sent" && order.listed)
      ? undefined
      : order;
  };
};
