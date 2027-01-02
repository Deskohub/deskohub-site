import {
  type CustomerReservationAccess,
  type CustomerReservationOrderId,
  type CustomerReservationParty,
  type CustomerReservationSummary,
  orderReservationLists,
} from "@deskohub/workspace-customer-api";
import { Array as Arr, DateTime, Option } from "effect";
import type { AppLocale } from "../../i18n/app-locale";
import { formatInstant, parseInstant } from "../../i18n/date-time-format";
import { m } from "../../i18n/messages";
import { offersAccessCode, opensReservationStatus } from "../account-gating";
import { accessPinHint } from "./access-pin-hint";
import type { TicketBadgeKind } from "./booking-ticket-model";
import {
  bookingDateRange,
  bookingTimeLine,
  historyBadgeKind,
  shortDate,
} from "./booking-ticket-text";
import {
  type BookingCountdown,
  bookingCountdown,
  type DateTileParts,
  dateTileParts,
} from "./booking-time";
import {
  isTeamTableProduct,
  reservationProductTitle,
} from "./reservation-labels";
import type {
  SavedReservation,
  SavedReservationHistory,
} from "./reservations-cache";

/**
 * A reservation the list shows. A fresh history row has more (the other
 * party), which the list doesn't show; saved rows have only what the device
 * keeps, never today's PIN.
 */
export type ReservationListRow = SavedReservation & {
  readonly reviewSandbox?: CustomerReservationSummary["reviewSandbox"];
  readonly todayAccess?: CustomerReservationAccess;
  /** A fresh row's withdrawal entry point; saved rows never keep it. */
  readonly withdrawal?: CustomerReservationSummary["withdrawal"];
  /** The other party, on a fresh row only. */
  readonly party?: CustomerReservationParty;
};

/** The list's groups, as the site's account page shows them. */
export interface ReservationGroups {
  /** The current reservation shown large, the first of the current ones. */
  readonly featured: Option.Option<ReservationListRow>;
  /** The other current and upcoming reservations, as compact rows. */
  readonly moreCurrent: ReadonlyArray<ReservationListRow>;
  readonly past: ReadonlyArray<ReservationListRow>;
  /** Reservations whose time couldn't be read. */
  readonly undated: ReadonlyArray<ReservationListRow>;
  /** Whether the account has no reservations at all. */
  readonly empty: boolean;
}

const instantOf = (iso: string | null | undefined) =>
  Option.flatMap(Option.fromNullishOr(iso), parseInstant);

const hasEndedBy =
  (now: DateTime.DateTime) =>
  ({ endsAt }: ReservationListRow) =>
    Option.exists(instantOf(endsAt), (end) =>
      DateTime.isLessThanOrEqualTo(end, now)
    );

/**
 * Groups a history at `now`. A current reservation stays current until it
 * ends; one that has ended since the history was read (a saved history read
 * later) moves to the past ones. Both are put in the server's order again:
 * an ended one belongs among the past ones, and a history an earlier version
 * saved has its current ones in another order.
 */
export const reservationGroups = (
  history: {
    readonly [Group in keyof SavedReservationHistory]: ReadonlyArray<ReservationListRow>;
  },
  now: DateTime.DateTime
): ReservationGroups => {
  const ended = history.current.filter(hasEndedBy(now));
  return ordered({
    current: history.current.filter((row) => !ended.includes(row)),
    past: [...ended, ...history.past],
    undated: history.unavailable,
  });
};

const ordered = ({
  undated,
  ...lists
}: Record<
  "current" | "past" | "undated",
  ReadonlyArray<ReservationListRow>
>): ReservationGroups => {
  const { current, past } = orderReservationLists(lists, (row) => row);
  return {
    featured: Arr.head(current),
    moreCurrent: current.slice(1),
    past,
    undated,
    empty: current.length === 0 && past.length === 0 && undated.length === 0,
  };
};

export const noReservations = ordered({ current: [], past: [], undated: [] });

const currentOf = ({ featured, moreCurrent }: ReservationGroups) => [
  ...Option.toArray(featured),
  ...moreCurrent,
];

/** Every row of the groups. */
export const rowsOf = (groups: ReservationGroups) => [
  ...currentOf(groups),
  ...groups.past,
  ...groups.undated,
];

/** `groups` with current `rows`, each in place of its order's row. */
export const groupsWithRows = (
  groups: ReservationGroups,
  rows: ReadonlyArray<ReservationListRow>
): ReservationGroups => {
  const replaced = new Set(rows.map(({ orderId }) => orderId));
  const others = (list: ReadonlyArray<ReservationListRow>) =>
    list.filter(
      ({ orderId }) => orderId === undefined || !replaced.has(orderId)
    );
  return ordered({
    current: [...others(currentOf(groups)), ...rows],
    past: others(groups.past),
    undated: others(groups.undated),
  });
};

const timeLineOf = (
  row: ReservationListRow,
  locale: AppLocale,
  date?: (start: DateTime.DateTime) => string
): string =>
  Option.match(Option.all([instantOf(row.startsAt), instantOf(row.endsAt)]), {
    onNone: () => m.reservations_value_unavailable({}, { locale }),
    onSome: ([start, end]) =>
      bookingTimeLine(
        start,
        end,
        locale,
        date?.(start),
        isTeamTableProduct(row.product)
      ),
  });

/** A later or past reservation as its compact row shows it. */
export interface ReservationRowView {
  readonly title: string;
  /** Its day's tile; none when its time can't be read. */
  readonly date: Option.Option<DateTileParts>;
  /**
   * The time (with seats for an office or Team Table), or for a past cancelled one only
   * that it was cancelled. Always shown, the badge beside it.
   */
  readonly detail: string;
  /** The status badge of an upcoming one not confirmed yet. */
  readonly badge: Option.Option<TicketBadgeKind>;
}

const seatsOf = (row: ReservationListRow, locale: AppLocale) =>
  (row.product.kind === "office" || isTeamTableProduct(row.product)) &&
  row.seats !== null
    ? Option.some(m.reservations_seats({ count: row.seats }, { locale }))
    : Option.none();

/** A compact row's time: the date range for a booking of several whole days. */
const rowTimeLineOf = (row: ReservationListRow, locale: AppLocale): string =>
  Option.match(Option.all([instantOf(row.startsAt), instantOf(row.endsAt)]), {
    onNone: () => m.reservations_value_unavailable({}, { locale }),
    onSome: ([start, end]) =>
      isTeamTableProduct(row.product)
        ? bookingTimeLine(start, end, locale, undefined, true)
        : (bookingDateRange(start, end, locale) ??
          bookingTimeLine(start, end, locale)),
  });

export const reservationRowView = (
  row: ReservationListRow,
  place: "later" | "past",
  locale: AppLocale
): ReservationRowView => {
  const cancelled = row.status === "cancelled";
  const badge = historyBadgeKind(row.status);
  return {
    title: reservationProductTitle(row.product, locale),
    date: Option.map(instantOf(row.startsAt), (start) =>
      dateTileParts(start, locale)
    ),
    // A past booking says only that it was cancelled, never "not charged":
    // the history can't tell whether a payment was taken.
    detail:
      place === "past" && cancelled
        ? m.reservationStatusCancelled({}, { locale })
        : [
            rowTimeLineOf(row, locale),
            ...Option.toArray(seatsOf(row, locale)),
            ...Option.toArray(
              Option.fromUndefinedOr(row.todayAccess?.tableName)
            ),
          ].join(" · "),
    badge:
      place === "later" && (badge === "pending" || badge === "attention")
        ? Option.some(badge)
        : Option.none(),
  };
};

/** What the next booking's ticket shows under its stub line. */
export type NextAccess =
  /** A status-only booking, or saved data without access eligibility. */
  | { readonly _tag: "Unavailable" }
  /** Confirmed, but the server can't be reached for its PIN. */
  | { readonly _tag: "Offline" }
  /** Today's PIN, shown on the ticket. */
  | { readonly _tag: "Pin"; readonly code: string; readonly until: string }
  /** The PIN waits on its screen. */
  | { readonly _tag: "Ready"; readonly hint: string | undefined }
  /** The booking isn't confirmed yet: the PIN follows payment. */
  | { readonly _tag: "AfterPayment" };

/** The next booking as its ticket shows it. */
export interface NextReservationView {
  readonly title: string;
  readonly badge: TicketBadgeKind;
  readonly countdown: Option.Option<BookingCountdown>;
  readonly date: Option.Option<DateTileParts>;
  /** Its day and time. */
  readonly when: string;
  readonly access: NextAccess;
}

export const nextReservationView = (
  row: ReservationListRow,
  now: DateTime.DateTime,
  locale: AppLocale,
  {
    fresh,
    unreachable = false,
  }: {
    readonly fresh: boolean;
    /** The saved list shows because the server didn't answer. */
    readonly unreachable?: boolean;
  }
): NextReservationView => {
  const start = instantOf(row.startsAt);
  const end = instantOf(row.endsAt);
  const countdown = Option.flatMap(Option.all([start, end]), ([start, end]) =>
    bookingCountdown(now, start, end)
  );
  const isToday = Option.exists(
    countdown,
    ({ kind }) => kind === "open-now" || kind === "today"
  );
  const badge = historyBadgeKind(row.status);
  const timeOf = (iso: string | undefined) =>
    Option.map(instantOf(iso), (instant) =>
      formatInstant(instant, locale, "time")
    );
  const access = (): NextAccess => {
    if (badge !== "confirmed") return { _tag: "AfterPayment" };
    if (!fresh && unreachable) return { _tag: "Offline" };
    // Saved summaries omit the other party and sandbox marker.
    if (!fresh || !offersAccessCode(row) || row.party?.kind === "booked-for")
      return { _tag: "Unavailable" };
    if (row.todayAccess !== undefined) {
      return {
        _tag: "Pin",
        code: row.todayAccess.code,
        until: Option.getOrElse(timeOf(row.todayAccess.accessEndsAt), () => ""),
      };
    }
    return {
      _tag: "Ready",
      hint: Option.getOrUndefined(
        Option.map(instantOf(row.accessStartsAt), (from) =>
          accessPinHint(from, now, locale)
        )
      ),
    };
  };
  return {
    title: reservationProductTitle(row.product, locale),
    badge,
    countdown,
    date: Option.map(start, (start) => dateTileParts(start, locale)),
    when: [
      timeLineOf(row, locale, (start) =>
        isToday
          ? m.reservations_countdown_today({}, { locale })
          : shortDate(start, locale)
      ),
      ...Option.toArray(seatsOf(row, locale)),
      ...Option.toArray(Option.fromUndefinedOr(row.todayAccess?.tableName)),
    ].join(" · "),
    access: access(),
  };
};

/** The order a row opens the status screen of; none when it isn't navigable. */
export const reservationStatusTarget = (
  row: ReservationListRow
): Option.Option<CustomerReservationOrderId> =>
  opensReservationStatus(row)
    ? Option.fromNullishOr(row.orderId)
    : Option.none();
