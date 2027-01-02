import { Atom } from "effect/reactivity";

/**
 * A checkout whose submission may have reached the server, which may be
 * taking its payment.
 */
interface SentCheckout {
  readonly orderId: string;
  /** The checkout request it was started from. */
  readonly request: object;
  /** The flow that sent it, which alone may resend the same submission. */
  readonly sentBy: symbol;
}

type SentCheckouts = ReadonlyArray<SentCheckout>;

/**
 * The checkouts sent since the app started. It outlives every checkout
 * screen, so coming back to one (Back and Forward, a second tap, another
 * tab) finds the payment instead of a Pay button. An order leaves it only
 * once the server says that its payment never started or ended unpaid.
 *
 * Memory is enough: a checkout can be paid only with the signed state the
 * app keeps in memory too, so after a restart there is nothing to pay from,
 * and the server starts no second payment for an order.
 */
export const sentCheckoutsAtom = Atom.keepAlive(Atom.make<SentCheckouts>([]));

/** The order another flow sent, when `request` or `orderId` names it. */
export const orderSentElsewhere = (
  sent: SentCheckouts,
  flow: {
    readonly id: symbol;
    readonly request: object;
    readonly orderId: string | undefined;
  }
): string | undefined =>
  sent.find(
    ({ orderId, request, sentBy }) =>
      sentBy !== flow.id &&
      (orderId === flow.orderId || request === flow.request)
  )?.orderId;

export const markSent =
  (checkout: SentCheckout) =>
  (sent: SentCheckouts): SentCheckouts =>
    sent.some(({ orderId }) => orderId === checkout.orderId)
      ? sent
      : [...sent, checkout];

/** The server says the order's payment never started, or ended unpaid. */
export const markUnsent =
  (order: string) =>
  (sent: SentCheckouts): SentCheckouts =>
    sent.some(({ orderId }) => orderId === order)
      ? sent.filter(({ orderId }) => orderId !== order)
      : sent;
