import { DateTime } from "effect";
import {
  pragueMidnight,
  pragueToday,
} from "../../booking/selection/prague-date";
import type { AppLocale } from "../../i18n/app-locale";
import { formatInstant } from "../../i18n/date-time-format";
import { m } from "../../i18n/messages";
import { shortDate } from "./booking-ticket-text";

/**
 * Under the PIN button: from when the PIN works, or, before the Prague day
 * that access starts on, from when the server shows it; and that showing it
 * takes a connection, since the phone never keeps it.
 */
export const accessPinHint = (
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
  return [
    DateTime.isLessThan(now, shownFrom)
      ? m.reservations_pin_shown_from({ time: timeOf(shownFrom) }, { locale })
      : m.reservations_pin_works_from({ time: timeOf(worksFrom) }, { locale }),
    m.reservations_pin_needs_connection({}, { locale }),
  ].join("\n");
};
