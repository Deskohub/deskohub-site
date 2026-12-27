import type {
  CustomerEstablishment,
  CustomerReservationOrderId,
  CustomerTeamTableStatus,
} from "@deskohub/workspace-customer-api";
import { Array as Arr, DateTime, Option } from "effect";
import { AsyncResult, Atom } from "effect/reactivity";
import Armchair from "lucide-react-native/icons/armchair";
import Clock from "lucide-react-native/icons/clock";
import MapPin from "lucide-react-native/icons/map-pin";
import Monitor from "lucide-react-native/icons/monitor";
import Receipt from "lucide-react-native/icons/receipt";
import {
  pragueMidnight,
  pragueToday,
} from "../../booking/selection/prague-date";
import { monitorOptionName } from "../../booking/ui/price-line-description";
import type { AppLocale } from "../../i18n/app-locale";
import { formatInstant, parseInstant } from "../../i18n/date-time-format";
import { m } from "../../i18n/messages";
import { formatMoney } from "../../i18n/money-format";
import type { TicketLead, TicketMetaLine } from "./booking-ticket";
import type { BookingTicketModel } from "./booking-ticket-model";
import {
  bookingTimeLine,
  priceText,
  shortDate,
  ticketLead,
} from "./booking-ticket-text";
import {
  bookingCountdown,
  type DateTileParts,
  dateTileParts,
} from "./booking-time";
import type { BookingEvent } from "./calendar-event";
import { establishmentPlace } from "./establishment";
import {
  reservationKindTitle,
  reservationProductTitle,
} from "./reservation-labels";
import type { ReservationListRow } from "./reservation-list-model";
import { reservationsListAtom } from "./reservations-list-state";
import type { ReservationOrder } from "./status-refresh";

/**
 * The order's entry in the reservations list the app already holds (fresh
 * or saved), if any: what the order's status doesn't carry, such as the
 * product's tier and the lock's window, comes from there.
 */
export const reservationOfOrderAtom = Atom.family(
  (orderId: CustomerReservationOrderId) =>
    Atom.make((get) =>
      Option.flatMap(
        AsyncResult.value(get(reservationsListAtom)),
        ({ groups }) =>
          Arr.findFirst(
            [
              ...Option.toArray(groups.featured),
              ...groups.moreCurrent,
              ...groups.past,
              ...groups.undated,
            ],
            (row) => row.orderId === orderId
          )
      )
    )
);

/** An order's booking ticket, as text. */
export interface OrderTicketView {
  readonly lead: TicketLead | undefined;
  readonly date: DateTileParts | undefined;
  readonly title: string;
  readonly lines: ReadonlyArray<string>;
  readonly meta: ReadonlyArray<TicketMetaLine>;
  /** When the PIN shows, then when it starts working, under the PIN button. */
  readonly accessHint: string | undefined;
  /** The booking as a calendar event, once its times are known. */
  readonly event: BookingEvent | undefined;
}

const instantOf = (iso: string | null | undefined) =>
  Option.flatMap(Option.fromNullishOr(iso), parseInstant);

const timesOf = (booking: {
  readonly startsAt?: string | null;
  readonly endsAt?: string | null;
}) => Option.all([instantOf(booking.startsAt), instantOf(booking.endsAt)]);

/**
 * The booked start and end: the order's, else its list entry's. An order
 * whose payment ended unpaid carries no times, while the list keeps them.
 */
const bookedTimesOf = (
  order: ReservationOrder,
  reservation: Option.Option<ReservationListRow>
) => Option.orElse(timesOf(order), () => Option.flatMap(reservation, timesOf));

/**
 * The product's catalog name: the list's product when the list holds the
 * order (its tier), else the tier the order would book again, else its kind.
 */
const orderTitle = (
  order: ReservationOrder,
  reservation: Option.Option<ReservationListRow>,
  locale: AppLocale
) =>
  order.kind === "table"
    ? reservationKindTitle("table", locale)
    : Option.match(reservation, {
        onSome: (row) => reservationProductTitle(row.product, locale),
        onNone: () => {
          const tier = order.bookedSelection?.selection.tier;
          return tier === undefined
            ? reservationKindTitle(order.kind, locale)
            : reservationProductTitle({ kind: "cowork", tier }, locale);
        },
      });

/**
 * A Team Table's seats: the order's, else its list entry's. An order moved off
 * a quarter hour names no product, while the list keeps the seats.
 */
export const teamTableSeatsOf = (
  order: CustomerTeamTableStatus,
  reservation: Option.Option<ReservationListRow>
) =>
  order.product?.seats ??
  Option.getOrUndefined(reservation)?.seats ??
  undefined;

/** The booking's extras: early setup, a monitor workstation, office seats. */
const extras = (
  order: ReservationOrder,
  reservation: Option.Option<ReservationListRow>,
  locale: AppLocale
): ReadonlyArray<TicketMetaLine> => {
  const selection =
    order.kind === "table" ? undefined : order.bookedSelection?.selection;
  const seats =
    order.kind === "table"
      ? teamTableSeatsOf(order, reservation)
      : selection?.seats;
  return [
    ...Option.toArray(
      Option.map(instantOf(order.setupStartsAt), (setup) => ({
        key: "setup",
        icon: Clock,
        text: m.reservations_setup_from(
          { time: formatInstant(setup, locale, "time") },
          { locale }
        ),
      }))
    ),
    ...(selection?.monitorOption === undefined
      ? []
      : [
          {
            key: "monitor",
            icon: Monitor,
            text: m.booking_checkout_line_workstation({}, { locale }),
            detail: monitorOptionName(selection.monitorOption),
          },
        ]),
    ...((order.kind === "office" || order.kind === "table") &&
    seats !== undefined
      ? [
          {
            key: "seats",
            icon: Armchair,
            text: m.reservations_seats({ count: seats }, { locale }),
          },
        ]
      : []),
    ...(order.kind === "table" && order.tableName !== undefined
      ? [
          {
            key: "table",
            icon: Armchair,
            text: m.reservations_table_assigned({}, { locale }),
            detail: order.tableName,
          },
        ]
      : []),
  ];
};

/**
 * From when the PIN works, or, before the Prague day that access starts on,
 * from when the server shows it.
 */
const pinHint = (
  worksFrom: DateTime.Utc,
  now: DateTime.DateTime,
  locale: AppLocale
): string => {
  const shownFrom = DateTime.fromDateUnsafe(
    pragueMidnight(pragueToday(DateTime.toDateUtc(worksFrom)))
  );
  const timeOf = (at: DateTime.Utc) =>
    m.reservations_date_time(
      { date: shortDate(at, locale), time: formatInstant(at, locale, "time") },
      { locale }
    );
  return DateTime.isLessThan(now, shownFrom)
    ? m.reservations_pin_shown_from({ time: timeOf(shownFrom) }, { locale })
    : m.reservations_pin_works_from({ time: timeOf(worksFrom) }, { locale });
};

export const orderTicketView = ({
  order,
  model,
  reservation,
  establishment,
  now,
  locale,
}: {
  readonly order: ReservationOrder;
  readonly model: BookingTicketModel;
  readonly reservation: Option.Option<ReservationListRow>;
  readonly establishment: Option.Option<CustomerEstablishment>;
  readonly now: DateTime.DateTime;
  readonly locale: AppLocale;
}): OrderTicketView => {
  const times = bookedTimesOf(order, reservation);
  const reservationEnded =
    model.badge === "cancelled" || model.badge === "withdrawn";
  const scheduledTimes = reservationEnded ? Option.none() : times;
  const accessStartsAt = Option.flatMap(reservation, (row) =>
    instantOf(row.accessStartsAt)
  );
  const title = orderTitle(order, reservation, locale);
  return {
    event: Option.getOrUndefined(
      Option.map(scheduledTimes, ([start, end]) => ({
        orderId: order.orderId,
        title,
        start,
        end,
        location: Option.getOrUndefined(
          Option.map(establishment, (place) => place.formattedAddress)
        ),
      }))
    ),
    lead: ticketLead(
      model.reason,
      Option.flatMap(scheduledTimes, ([start, end]) =>
        bookingCountdown(now, start, end)
      ),
      locale
    ),
    date: Option.getOrUndefined(
      Option.map(times, ([start]) => dateTileParts(start, locale))
    ),
    title,
    lines: [
      Option.match(times, {
        onNone: () => m.reservations_value_unavailable({}, { locale }),
        onSome: ([start, end]) =>
          bookingTimeLine(
            start,
            end,
            locale,
            undefined,
            order.kind === "table"
          ),
      }),
    ],
    meta: [
      ...Option.toArray(
        Option.map(establishment, (place) => ({
          key: "place",
          icon: MapPin,
          text: establishmentPlace(place),
        }))
      ),
      ...extras(order, reservation, locale),
      ...(order.total === undefined
        ? []
        : [
            {
              key: "price",
              icon: Receipt,
              text: priceText(
                formatMoney(order.total, locale),
                model.price,
                locale
              ),
            },
          ]),
    ],
    accessHint: reservationEnded
      ? undefined
      : Option.getOrUndefined(
          Option.map(accessStartsAt, (from) => pinHint(from, now, locale))
        ),
  };
};
