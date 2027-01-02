import { useAtom, useAtomSet, useAtomValue } from "@effect/atom-react";
import { Cause, Exit, Option } from "effect";
import { useFocusEffect, useNavigation, useRouter } from "expo-router";
import {
  useCallback,
  useEffect,
  useEffectEvent,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { bookCheckoutHref } from "../../booking/booking-routes";
import {
  checkoutRequestAtom,
  heldReviewAtom,
} from "../../booking/checkout/checkout-flow";
import { retryMessage } from "../../booking/checkout-screen/checkout-copy";
import type { BookingSelection } from "../../booking/selection/booking-selection";
import { useAppLocale } from "../../i18n/locale-context";
import type { PaymentRecovery } from "./booking-ticket-model";
import {
  PaymentPageOutcome,
  type PaymentRecoveryFailed,
  PaymentRetryOutcome,
  reopenPaymentPageAtom,
  retryPaymentAtom,
} from "./payment-recovery";
import { paymentRetryRefusalMessage } from "./payment-recovery-copy";
import type { ReservationOrder } from "./status-refresh";

/** Whether a hold has run out; reads the order again once as it does. */
const useHoldEnded = (
  expiresAt: string | undefined,
  onEnded: () => void
): boolean => {
  const endsAt =
    expiresAt === undefined ? Number.POSITIVE_INFINITY : Date.parse(expiresAt);
  const [ended, setEnded] = useState(() => Date.now() >= endsAt);
  const readAgain = useEffectEvent(onEnded);
  useEffect(() => {
    const left = endsAt - Date.now();
    setEnded(left <= 0);
    if (left <= 0 || !Number.isFinite(left)) return;
    const timer = setTimeout(() => {
      setEnded(true);
      readAgain();
    }, left);
    return () => clearTimeout(timer);
  }, [endsAt]);
  return ended;
};

/**
 * The booking ticket's ways to still pay an unpaid order: open its payment
 * page again, or pay a failed, cancelled or expired order again in place. What the
 * server answers decides what the ticket offers next, and the order's status
 * is read again after each: a page it won't reopen isn't offered until a
 * fresh read says it can be (the provider's answer can change), and a retry
 * it refuses says why and isn't offered again on this visit, unless the order
 * has a payment: then the fresh status takes over. A notice goes once the
 * order's status moves on from the one it explains.
 */
export const usePaymentRecovery = (
  order: ReservationOrder,
  /** What the order books, from the order or its reservation in the list. */
  booked:
    | {
        readonly selection: BookingSelection;
        readonly earlySetup?: boolean | undefined;
      }
    | undefined,
  {
    onCheckAgain,
    onPaymentPageLeft,
  }: {
    readonly onCheckAgain: () => void;
    readonly onPaymentPageLeft: () => void;
  }
) => {
  const locale = useAppLocale();
  const router = useRouter();
  const navigation = useNavigation();
  const routeOwner = useRef<symbol | undefined>(undefined);
  const latestAttempt = useRef<symbol | undefined>(undefined);
  useLayoutEffect(
    () => () => {
      routeOwner.current = undefined;
    },
    []
  );
  useFocusEffect(
    useCallback(() => {
      routeOwner.current = Symbol();
      return () => {
        routeOwner.current = undefined;
      };
    }, [])
  );

  // Width changes can hide this ticket while its payment action is running.
  // An attempt may still finish until the initiating route or ticket leaves.
  const startAttempt = () => {
    const owner = routeOwner.current;
    if (owner === undefined || !navigation.isFocused()) return undefined;
    const attempt = Symbol();
    latestAttempt.current = attempt;
    return () =>
      routeOwner.current === owner &&
      latestAttempt.current === attempt &&
      navigation.isFocused();
  };
  const setCheckoutRequest = useAtomSet(checkoutRequestAtom);
  const [reopened, runReopen] = useAtom(reopenPaymentPageAtom, {
    mode: "promiseExit",
  });
  const [retried, runRetry] = useAtom(retryPaymentAtom, {
    mode: "promiseExit",
  });
  // The read the page was refused on; a fresh read decides again.
  const [pageClosedOn, setPageClosedOn] = useState<
    ReservationOrder | undefined
  >(undefined);
  const [retryRefused, setRetryRefused] = useState(false);
  const [shownNotice, setShownNotice] = useState<
    | { readonly message: string; readonly on: ReservationOrder["status"] }
    | undefined
  >(undefined);
  const notice =
    shownNotice?.on === order.status ? shownNotice.message : undefined;
  const setNotice = (message: string | undefined) =>
    setShownNotice(
      message === undefined ? undefined : { message, on: order.status }
    );

  /** A failure with no answer to act on says what to try; nothing else changes. */
  const failed = (cause: Cause.Cause<PaymentRecoveryFailed>) =>
    Option.map(Cause.findErrorOption(cause), ({ kind }) =>
      setNotice(retryMessage(kind, locale))
    );

  const reopen = async () => {
    const ownsAttempt = startAttempt();
    if (!ownsAttempt) return;
    setNotice(undefined);
    const exit = await runReopen({ orderId: order.orderId, ownsAttempt });
    if (!ownsAttempt()) return;
    Exit.match(exit, {
      onFailure: failed,
      onSuccess: (outcome) =>
        PaymentPageOutcome.$match(outcome, {
          Opened: onPaymentPageLeft,
          Abandoned: () => undefined,
          Closed: () => {
            setPageClosedOn(order);
            onCheckAgain();
          },
          NotFound: onCheckAgain,
        }),
    });
  };

  const retry = async () => {
    if (booked === undefined) return;
    const ownsAttempt = startAttempt();
    if (!ownsAttempt) return;
    setNotice(undefined);
    const exit = await runRetry({ orderId: order.orderId, locale });
    if (!ownsAttempt()) return;
    Exit.match(exit, {
      onFailure: failed,
      onSuccess: (outcome) =>
        PaymentRetryOutcome.$match(outcome, {
          Checkout: ({ checkout, details }) => {
            setCheckoutRequest(
              Option.some({
                _tag: "PaymentRetry",
                locale,
                selection: booked.selection,
                ...(booked.earlySetup === undefined
                  ? {}
                  : { earlySetup: booked.earlySetup }),
                checkout,
                details,
                previousTotal: order.total ?? checkout.summary.total,
              })
            );
            router.push(bookCheckoutHref);
          },
          CheckLater: ({ reason }) => {
            setNotice(paymentRetryRefusalMessage(reason, locale));
            onCheckAgain();
          },
          BookAgain: ({ reason }) => {
            setRetryRefused(true);
            setNotice(paymentRetryRefusalMessage(reason, locale));
            onCheckAgain();
          },
          NotFound: onCheckAgain,
        }),
    });
  };

  const held = Option.filter(
    useAtomValue(heldReviewAtom),
    ({ review }) => review.checkout.orderId === order.orderId
  );
  const resume = () =>
    Option.map(held, ({ request, review }) => {
      if (startAttempt() === undefined) return;
      setCheckoutRequest(Option.some({ ...request, resume: review }));
      router.push(bookCheckoutHref);
    });
  const holdEnded = useHoldEnded(order.holdExpiresAt, onCheckAgain);

  const offer: PaymentRecovery = {
    pageReopenable:
      order.paymentPageReopenable === true && pageClosedOn !== order,
    // Without what the order books, its review can't be shown; booking again
    // is the way on.
    retryRefused: retryRefused || booked === undefined,
    checkoutKept: Option.isSome(held),
    holdEnded,
  };
  return {
    offer,
    notice,
    reopen: () => void reopen(),
    retry: () => void retry(),
    resume: () => void resume(),
    reopening: reopened.waiting,
    retrying: retried.waiting,
    busy: reopened.waiting || retried.waiting,
  };
};
