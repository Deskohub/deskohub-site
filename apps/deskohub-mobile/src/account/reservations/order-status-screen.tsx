import type { CustomerReservationOrderId } from "@deskohub/workspace-customer-api";
import { RegistryContext, useAtomSet, useAtomValue } from "@effect/atom-react";
import { DateTime, Match, Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import {
  type Href,
  useFocusEffect,
  useIsFocused,
  useNavigation,
  useRouter,
} from "expo-router";
import CalendarPlus from "lucide-react-native/icons/calendar-plus";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import Download from "lucide-react-native/icons/download";
import FileText from "lucide-react-native/icons/file-text";
import Mail from "lucide-react-native/icons/mail";
import RotateCcw from "lucide-react-native/icons/rotate-ccw";
import Search from "lucide-react-native/icons/search";
import Undo2 from "lucide-react-native/icons/undo-2";
import {
  type ReactNode,
  useCallback,
  useContext,
  useLayoutEffect,
  useRef,
  useState,
} from "react";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { reservationsHref } from "../../booking/booking-routes";
import { AsyncView, viewErrorOf } from "../../customer-api/async-view";
import { accountAtom } from "../../customer-api/customer-data-runtime";
import {
  type CustomerRequestFailure,
  CustomerViewError,
  isPassingViewError,
  isUnreachableViewError,
} from "../../customer-api/customer-view-error";
import { sharedViewErrorMessage } from "../../customer-api/customer-view-error-message";
import {
  DownloadShareFailure,
  downloadShareFailureOf,
} from "../../customer-api/share-downloaded-file";
import type { AppLocale } from "../../i18n/app-locale";
import { formatInstant, parseInstant } from "../../i18n/date-time-format";
import { useAppLocale } from "../../i18n/locale-context";
import { m } from "../../i18n/messages";
import { formatMoney } from "../../i18n/money-format";
import { openContactPage } from "../../routing/open-contact-page";
import { AppBar } from "../../ui/app-bar";
import { Card } from "../../ui/card";
import { Button, LiveMessage } from "../../ui/controls";
import { EmptyState } from "../../ui/empty-state";
import { FocusedStatusBar } from "../../ui/focused-status-bar";
import { Icon } from "../../ui/icon";
import { ListGroup, ListRow } from "../../ui/list";
import { useLiveRegionAnnouncement } from "../../ui/live-announcement";
import { Notice } from "../../ui/notice";
import { ScrollScreen } from "../../ui/scroll-screen";
import { Text } from "../../ui/text";
import { color, space } from "../../ui/tokens";
import { useContentColumn } from "../../ui/viewport";
import { AccessPinButton } from "./access-pin-button";
import {
  BookingSteps,
  BookingTicket,
  BookingTicketSkeleton,
} from "./booking-ticket";
import {
  type BookingTicketModel,
  orderCheckingOf,
  orderTicketModel,
} from "./booking-ticket-model";
import {
  countdownText,
  moneyNoteText,
  ticketBadge,
  ticketSteps,
} from "./booking-ticket-text";
import { type BookingEvent, calendarShareAtom } from "./calendar-event";
import { establishmentAtom } from "./establishment";
import { invoiceShareAtom } from "./invoice-share";
import { openBookingContact } from "./open-booking-contact";
import { OrderPeopleSection } from "./order-people-section";
import { offersAccessLink, offersInvoice } from "./order-status-kind";
import {
  focusGained,
  focusLost,
  focusReturned,
  focusVisibility,
  orderStatusAtoms,
  restartStatusVisit,
} from "./order-status-state";
import {
  orderTicketView,
  reservationOfOrderAtom,
  teamTableSeatsOf,
} from "./order-ticket-view";
import { bookedSelectionOf } from "./payment-recovery";
import { PinOfflineNote } from "./pin-offline-note";
import { PostOrderInvoiceAction } from "./post-order-invoice-action";
import { orderRebookingHref } from "./rebooking";
import { useRefreshBookingOnReturn } from "./refresh-on-return";
import { nextReservationView } from "./reservation-list-model";
import {
  canRefreshManually,
  type ReservationOrder,
  type StatusRefreshState,
} from "./status-refresh";
import { AutomaticRefresh, type StatusVisit } from "./status-refresh-rules";
import { teamTableSelectionOfReservation } from "./team-table-rebooking";
import { usePaymentRecovery } from "./use-payment-recovery";
import { WhenWithdrawable } from "./withdrawal-offer";
import { withdrawalRoute } from "./withdrawal-route";

const invoiceFailureMessage = (
  failure: DownloadShareFailure,
  locale: AppLocale
) =>
  DownloadShareFailure.$match(failure, {
    Share: () => m.reservations_invoice_share_failed({}, { locale }),
    Download: ({ error }) =>
      Match.value(error).pipe(
        Match.tag("InvoiceNotIssued", () =>
          m.reservations_invoice_not_issued({}, { locale })
        ),
        Match.tag("NotFound", () =>
          m.reservations_invoice_not_found({}, { locale })
        ),
        Match.orElse(
          (other) =>
            sharedViewErrorMessage(other, locale) ??
            m.account_error_unexpected({}, { locale })
        )
      ),
  });

const orderControls = {
  calendar: ListRow,
  invoice: ListRow,
  postOrderInvoice: PostOrderInvoiceAction,
};

export type OrderControlBindings = typeof orderControls;

/** Keep every registered control in the list, applying eligibility per order. */
function ReservationActions({
  children,
}: {
  readonly children: Record<
    keyof OrderControlBindings | "contact" | "withdraw",
    ReactNode
  >;
}) {
  return <ListGroup>{Object.values(children)}</ListGroup>;
}

/** Calendar, invoice and Contact us: the quiet rows under a confirmed ticket. */
function MoreActions({
  order,
  event,
  invoiceAllowed,
  withdrawn = false,
  announce,
}: {
  readonly order: ReservationOrder;
  readonly invoiceAllowed: boolean;
  /** Withdrawn from already: no second withdrawal. */
  readonly withdrawn?: boolean;
  /** The booking as a calendar event; none while its times are unknown. */
  readonly event: BookingEvent | undefined;
  readonly announce: boolean;
}) {
  const locale = useAppLocale();
  const router = useRouter();
  const invoice = useAtomValue(invoiceShareAtom(order.orderId));
  const shareInvoice = useAtomSet(invoiceShareAtom(order.orderId));
  const calendar = useAtomValue(calendarShareAtom(order.orderId));
  const shareEvent = useAtomSet(calendarShareAtom(order.orderId));
  const failure = AsyncResult.isFailure(invoice)
    ? downloadShareFailureOf(invoice.cause)
    : undefined;
  const over =
    withdrawn ||
    order.reservationCancelled === true ||
    (event !== undefined &&
      DateTime.isLessThan(event.end, DateTime.nowUnsafe()));
  return (
    <>
      {!over && (
        <Text variant="bodySmall">
          {m.reservations_change_note({}, { locale })}
        </Text>
      )}
      <ReservationActions>
        {{
          calendar: event !== undefined && (
            <orderControls.calendar
              kind="action"
              icon={CalendarPlus}
              label={m.reservations_add_to_calendar({}, { locale })}
              trailing="none"
              disabled={calendar.waiting}
              onPress={() => shareEvent(event)}
            />
          ),
          invoice: invoiceAllowed && offersInvoice(order) && (
            <orderControls.invoice
              kind="action"
              icon={FileText}
              label={m.reservations_invoice_row({}, { locale })}
              trailing={<Icon icon={Download} size={20} color={color.ink3} />}
              disabled={invoice.waiting}
              onPress={() => shareInvoice()}
            />
          ),
          postOrderInvoice: invoiceAllowed && offersInvoice(order) && (
            <orderControls.postOrderInvoice orderId={order.orderId} />
          ),
          contact: (
            <ListRow
              kind="action"
              icon={Mail}
              label={m.reservations_contact({}, { locale })}
              trailing={
                <Icon icon={ChevronRight} size={20} color={color.ink3} />
              }
              onPress={() => openBookingContact(order.orderId, locale)}
            />
          ),
          withdraw: !withdrawn && !order.reservationCancelled && (
            <WhenWithdrawable orderId={order.orderId}>
              <ListRow
                kind="action"
                destructive
                icon={Undo2}
                label={m.reservationWithdrawalAction({}, { locale })}
                trailing={
                  <Icon icon={ChevronRight} size={20} color={color.ink3} />
                }
                onPress={() => router.push(...withdrawalRoute(order.orderId))}
              />
            </WhenWithdrawable>
          ),
        }}
      </ReservationActions>
      <LiveMessage
        role="status"
        message={
          announce && invoice.waiting
            ? m.reservations_invoice_preparing({}, { locale })
            : undefined
        }
      />
      <LiveMessage
        role="alert"
        message={
          !announce || failure === undefined
            ? undefined
            : invoiceFailureMessage(failure, locale)
        }
      />
      <LiveMessage
        role="alert"
        message={
          announce && AsyncResult.isFailure(calendar)
            ? m.reservations_calendar_share_failed({}, { locale })
            : undefined
        }
      />
    </>
  );
}

/** A quiet Contact us under a ticket whose booking needs help or ended. */
function ContactLink({
  orderId,
}: {
  readonly orderId: CustomerReservationOrderId;
}) {
  const locale = useAppLocale();
  return (
    <Button
      variant="quiet"
      icon={Mail}
      label={m.reservations_contact({}, { locale })}
      onPress={() => openBookingContact(orderId, locale)}
    />
  );
}

const holdEndText = (until: string, locale: AppLocale) =>
  Option.match(parseInstant(until), {
    onNone: () => "",
    onSome: (at) => formatInstant(at, locale, "time"),
  });

/** What stands under the perforation for the ticket's state. */
function TicketStub({
  model,
  order,
  rebookingHref,
  accessAllowed,
  accessHint,
  checking,
  onCheckAgain,
  paymentPageAction,
  retryPaymentAction,
  continuePaymentAction,
}: {
  readonly model: BookingTicketModel;
  readonly order: ReservationOrder;
  /** What the order books, for Book again. */
  readonly rebookingHref: Href;
  readonly accessAllowed: boolean;
  readonly accessHint: string | undefined;
  /** A read the customer asked for is under way. */
  readonly checking: boolean;
  readonly onCheckAgain: () => void;
  /** Opens the order's payment page again. */
  readonly paymentPageAction: ReactNode;
  /** Pays the order again, its details kept. */
  readonly retryPaymentAction: ReactNode;
  /** Goes on to pay the held order in the checkout it was left at. */
  readonly continuePaymentAction: ReactNode;
}) {
  const locale = useAppLocale();
  const router = useRouter();
  const { stub } = model;
  switch (stub._tag) {
    case "AccessPin":
      return accessAllowed && offersAccessLink(order) ? (
        <>
          <AccessPinButton orderId={order.orderId} />
          {accessHint !== undefined && (
            <Text variant="hint" style={styles.centred}>
              {accessHint}
            </Text>
          )}
        </>
      ) : null;
    case "BookAgain":
      return (
        <>
          {stub.note !== undefined && (
            <Text variant="bodySmall" tone="default">
              {moneyNoteText(stub.note, locale)}
            </Text>
          )}
          <Button
            icon={RotateCcw}
            label={m.reservations_book_again({}, { locale })}
            onPress={() => router.push(rebookingHref)}
          />
        </>
      );
    case "RetryPayment":
      return retryPaymentAction;
    case "Held":
      return (
        <>
          <Text variant="bodyStrong">
            {m.reservations_hold_until(
              { time: holdEndText(stub.until, locale) },
              { locale }
            )}
          </Text>
          <Text variant="bodySmall" tone="default">
            {m.reservations_hold_ends({}, { locale })}
          </Text>
          {stub.payable ? (
            continuePaymentAction
          ) : (
            <Text variant="bodySmall" tone="default">
              {m.reservations_hold_elsewhere({}, { locale })}
            </Text>
          )}
        </>
      );
    case "Withdrawn":
      return (
        <Text variant="bodySmall" tone="default">
          {m.withdrawal_ticket_note(
            { amount: formatMoney(stub.refundAmount, locale) },
            { locale }
          )}
        </Text>
      );
    case "Steps":
      return (
        <>
          <BookingSteps steps={ticketSteps(stub.steps, locale)} />
          {Option.match(stub.action, {
            onNone: () => null,
            onSome: (action) =>
              ({
                "check-again": (
                  <Button
                    icon={RotateCcw}
                    label={m.reservations_check_again({}, { locale })}
                    busy={checking}
                    onPress={onCheckAgain}
                  />
                ),
                contact: (
                  <Button
                    icon={Mail}
                    label={m.reservations_contact({}, { locale })}
                    onPress={() => openBookingContact(order.orderId, locale)}
                  />
                ),
                "payment-page": paymentPageAction,
              })[action],
          })}
        </>
      );
  }
}

function OrderTicket({
  state,
  onCheckAgain,
  onPaymentCheckAgain,
  onPaymentPageLeft,
  onTeamTableChanged,
  announce,
}: {
  readonly state: StatusRefreshState;
  readonly onCheckAgain: () => void;
  readonly onPaymentCheckAgain: () => void;
  /** The customer came back from the payment page: follow the payment. */
  readonly onPaymentPageLeft: () => void;
  readonly onTeamTableChanged: () => void;
  readonly announce: boolean;
}) {
  const locale = useAppLocale();
  const { order } = state;
  const reservation = useAtomValue(reservationOfOrderAtom(order.orderId));
  const row = Option.getOrUndefined(reservation);
  // Saved history strips party details. The endpoints authorize unknown viewers.
  const customerActionsAllowed =
    order.kind !== "table" || row?.party?.kind !== "booked-for";
  const booked =
    order.kind === "table" ? undefined : bookedSelectionOf(order, reservation);
  const bookedTable =
    order.kind === "table"
      ? {
          product:
            order.product ??
            (row?.product.kind === "other" ? row.product.teamTable : undefined),
          seats: teamTableSeatsOf(order, reservation),
          startsAt: order.startsAt ?? row?.startsAt,
          endsAt: order.endsAt ?? row?.endsAt,
        }
      : undefined;
  const tableSelection =
    bookedTable && teamTableSelectionOfReservation(bookedTable);
  const recovery = usePaymentRecovery(
    order,
    tableSelection === undefined ? booked : { selection: tableSelection },
    {
      onCheckAgain: onPaymentCheckAgain,
      onPaymentPageLeft,
    }
  );
  const rebookingHref: Href = orderRebookingHref(order, bookedTable ?? booked);
  const model = orderTicketModel(
    order,
    orderCheckingOf(state.automatic),
    recovery.offer
  );
  const establishment = AsyncResult.value(useAtomValue(establishmentAtom));
  const view = orderTicketView({
    order,
    model,
    reservation,
    establishment,
    now: DateTime.nowUnsafe(),
    locale,
  });
  const withdrawn = model.stub._tag === "Withdrawn";
  const badge = ticketBadge(model.badge, locale);
  // The status changes while the screen is open: announce the new one.
  const statusAnnouncement =
    view.lead?.kind === "reason"
      ? `${badge.label}. ${view.lead.text}`
      : badge.label;
  useLiveRegionAnnouncement(
    announce ? statusAnnouncement : undefined,
    "polite"
  );
  const readFailed =
    recovery.notice === undefined &&
    Option.exists(state.failure, isPassingViewError);
  // A payment action's answer, else the last read's own failure; a 429
  // reads as "temporarily limited".
  const failureMessage =
    recovery.notice ??
    Option.getOrUndefined(
      Option.map(
        state.failure,
        (failure) =>
          sharedViewErrorMessage(failure, locale) ??
          m.account_error_unexpected({}, { locale })
      )
    );
  return (
    <View style={styles.stack}>
      {/* Kept mounted so assistive tech announces each change. */}
      <Notice
        tone="warning"
        message={announce ? failureMessage : undefined}
        action={
          readFailed && canRefreshManually(state)
            ? { label: m.account_retry({}, { locale }), onPress: onCheckAgain }
            : undefined
        }
      />
      <BookingTicket
        lead={view.lead}
        badge={badge}
        date={view.date}
        dateTone={model.dim ? "dim" : "strong"}
        badgePlacement={withdrawn ? "inline" : "header"}
        title={view.title}
        lines={view.lines}
        meta={view.meta}
      >
        <TicketStub
          model={model}
          order={order}
          rebookingHref={rebookingHref}
          accessAllowed={customerActionsAllowed}
          accessHint={view.accessHint}
          checking={state.reading}
          onCheckAgain={onCheckAgain}
          paymentPageAction={
            <Button
              label={m.booking_checkout_payment_reopen({}, { locale })}
              busy={recovery.reopening}
              disabled={recovery.busy}
              onPress={recovery.reopen}
            />
          }
          retryPaymentAction={
            <Button
              icon={RotateCcw}
              label={m.booking_checkout_retry_pay({}, { locale })}
              busy={recovery.retrying}
              disabled={recovery.busy}
              onPress={recovery.retry}
            />
          }
          continuePaymentAction={
            <Button
              label={m.reservations_hold_continue({}, { locale })}
              onPress={recovery.resume}
            />
          }
        />
      </BookingTicket>
      {order.people !== undefined && (
        <OrderPeopleSection
          order={order}
          people={order.people}
          refreshing={state.reading}
          onTeamTableChanged={onTeamTableChanged}
        />
      )}
      {model.followUp === "more-actions" && (
        <MoreActions
          order={order}
          invoiceAllowed={customerActionsAllowed}
          event={view.event}
          withdrawn={withdrawn}
          announce={announce}
        />
      )}
      {model.followUp === "contact" && <ContactLink orderId={order.orderId} />}
    </View>
  );
}

/**
 * The booking as the reservations list last showed it, while its own status
 * can't be read: what was booked and when, without a PIN or actions that need
 * the order's current state.
 */
function ListedBooking({
  orderId,
  unreachable,
}: {
  readonly orderId: CustomerReservationOrderId;
  /** The server didn't answer, rather than refused. */
  readonly unreachable: boolean;
}) {
  const locale = useAppLocale();
  const row = Option.getOrUndefined(
    useAtomValue(reservationOfOrderAtom(orderId))
  );
  if (row === undefined) return null;
  const view = nextReservationView(row, DateTime.nowUnsafe(), locale, {
    fresh: false,
    unreachable,
  });
  return (
    <View style={styles.stack}>
      <BookingTicket
        lead={Option.getOrUndefined(
          Option.map(view.countdown, (countdown) => ({
            kind: "countdown" as const,
            text: countdownText(countdown, locale),
          }))
        )}
        title={view.title}
        date={Option.getOrUndefined(view.date)}
        dateTone={row.status === "cancelled" ? "dim" : "strong"}
        lines={[view.when]}
        badge={ticketBadge(view.badge, locale)}
      >
        {view.access._tag === "Offline" ? <PinOfflineNote /> : undefined}
      </BookingTicket>
      <ContactLink orderId={orderId} />
    </View>
  );
}

/** The order isn't the signed-in account's: say whose account this is. */
export function OrderNotFound({
  onReturn,
}: {
  readonly onReturn?: () => void;
}) {
  const locale = useAppLocale();
  const router = useRouter();
  const account = AsyncResult.value(useAtomValue(accountAtom));
  return (
    <Card>
      <EmptyState
        icon={Search}
        title={m.reservations_not_found_title({}, { locale })}
        body={Option.match(account, {
          onNone: () => m.reservations_order_not_found({}, { locale }),
          onSome: ({ email }) =>
            m.reservations_not_found_body({ email }, { locale }),
        })}
        live="polite"
      >
        <Button
          label={m.reservations_go_to_list({}, { locale })}
          onPress={onReturn ?? (() => router.dismissTo(reservationsHref))}
        />
        <Button
          variant="quiet"
          label={m.reservations_contact({}, { locale })}
          onPress={() => openContactPage()}
        />
      </EmptyState>
    </Card>
  );
}

/** The first read found no order the account may see. */
export const isNotFound = <E extends CustomerRequestFailure>(
  result: AsyncResult.AsyncResult<unknown, E>
) =>
  AsyncResult.isFailure(result) &&
  Option.isNone(AsyncResult.value(result)) &&
  CustomerViewError.$is("NotFound")(viewErrorOf(result.cause));

export function ReservationPaneHeading({
  onBack,
  closes = false,
}: {
  readonly onBack?: () => void;
  readonly closes?: boolean;
}) {
  const locale = useAppLocale();
  const insets = useSafeAreaInsets();
  const column = useContentColumn("form");
  const title = closes
    ? m.reservations_your_booking({}, { locale })
    : m.reservations_status_title({}, { locale });
  return (
    <View style={[column, { paddingTop: insets.top + space.md }]}>
      <FocusedStatusBar style="dark" />
      {onBack === undefined ? (
        <Text variant="display" role="heading">
          {title}
        </Text>
      ) : (
        <AppBar
          title={title}
          onBack={onBack}
          back={closes ? "close" : "back"}
          alignToContent
        />
      )}
    </View>
  );
}

/**
 * An order as its booking ticket (GET status, which refreshes the order and
 * spends the read budget): where it stands, and the one thing to do next.
 * It keeps itself up to date while visible, focused, and in the foreground;
 * pulling down checks again once it has stopped checking on its own.
 */
export function OrderStatusScreen({
  orderId,
  visit,
  active = true,
  heading,
  onMissingReturn,
}: {
  readonly orderId: CustomerReservationOrderId;
  readonly visit: StatusVisit;
  readonly active?: boolean;
  readonly heading?: ReactNode;
  readonly onMissingReturn?: () => void;
}) {
  const locale = useAppLocale();
  const navigation = useNavigation();
  const focused = useIsFocused();
  const registry = useContext(RegistryContext);
  const [owner] = useState(() => Symbol());
  const visible = useRef(active);
  const opened = useRef<CustomerReservationOrderId | undefined>(undefined);
  const focusAtom = orderStatusAtoms.focus(orderId);
  const currentFocus = useAtomValue(focusAtom);
  const result = useAtomValue(orderStatusAtoms.status(orderId));
  const setFocus = useAtomSet(focusAtom);
  const tap = useAtomSet(orderStatusAtoms.refreshRequests(orderId));

  useLayoutEffect(() => {
    visible.current = active;
    setFocus(focusVisibility(owner, active));
  }, [active, owner, setFocus]);

  useFocusEffect(
    useCallback(() => {
      const focus = opened.current === orderId ? focusReturned : focusGained;
      opened.current = orderId;
      setFocus(focus(visit, owner, visible.current));
      return () => setFocus(focusLost(owner));
    }, [orderId, owner, setFocus, visit])
  );

  const ownsRefresh = () => {
    const focus = registry.get(focusAtom);
    return focus.owner === owner && focus.visible && navigation.isFocused();
  };
  const retryRead = () => {
    if (ownsRefresh()) setFocus(restartStatusVisit(owner));
  };
  // After a failed first read the refreshes have ended: start them again.
  const refresh = () => {
    if (ownsRefresh()) {
      if (AsyncResult.isFailure(result)) setFocus(restartStatusVisit(owner));
      else tap((taps) => taps + 1);
    }
  };
  const checkAfterPayment = () => {
    const focus = registry.get(focusAtom);
    if (focus.owner !== owner || !navigation.isFocused()) return;
    if (focus.visible) refresh();
    // A payment outcome can invalidate the order while its preview is hidden.
    // Start the fresh read once the same preview is visible.
    else setFocus(restartStatusVisit(owner));
  };
  const refreshable = Option.match(AsyncResult.value(result), {
    onNone: () => AsyncResult.isFailure(result),
    onSome: canRefreshManually,
  });

  useRefreshBookingOnReturn({
    order: Option.getOrUndefined(AsyncResult.value(result))?.order,
    stopped: refreshable,
    read: retryRead,
  });

  // Automatic reads show in the steps; the pull indicator is for the reads
  // the customer asked for.
  const pulled = Option.match(AsyncResult.value(result), {
    onNone: () => result.waiting,
    onSome: (state) =>
      state.reading && AutomaticRefresh.$is("Stopped")(state.automatic),
  });
  const shown = AsyncResult.isSuccess(result)
    ? AsyncResult.success(result.value, { waiting: pulled })
    : result;

  return (
    <>
      {heading}
      <ScrollScreen
        refreshing={pulled && !AsyncResult.isInitial(result)}
        // Always set: the scroll view rebuilds its content, losing a typed
        // invitee, when the refresh control comes or goes.
        onRefresh={() => {
          if (refreshable) refresh();
        }}
      >
        {isNotFound(result) ? (
          <OrderNotFound onReturn={onMissingReturn} />
        ) : (
          <AsyncView
            result={shown}
            onRetry={retryRead}
            fallback={
              <ListedBooking
                orderId={orderId}
                unreachable={
                  AsyncResult.isFailure(result) &&
                  isUnreachableViewError(viewErrorOf(result.cause))
                }
              />
            }
            loading={
              <BookingTicketSkeleton
                label={m.account_loading({}, { locale })}
                stub="button"
              />
            }
          >
            {(state) => (
              <OrderTicket
                state={state}
                onCheckAgain={refresh}
                onPaymentCheckAgain={checkAfterPayment}
                onTeamTableChanged={retryRead}
                onPaymentPageLeft={() => {
                  if (!navigation.isFocused()) return;
                  setFocus(restartStatusVisit(owner, "after-payment"));
                }}
                announce={active && focused && currentFocus.owner === owner}
              />
            )}
          </AsyncView>
        )}
      </ScrollScreen>
    </>
  );
}

const styles = StyleSheet.create({
  stack: { gap: space.lg },
  centred: { textAlign: "center" },
});
