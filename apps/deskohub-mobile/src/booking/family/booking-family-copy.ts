import type {
  CustomerAvailability,
  CustomerReservationFamily,
} from "@deskohub/workspace-customer-api";
import { Match } from "effect";
import { sharedViewErrorMessage } from "../../customer-api/customer-view-error-message";
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import type { CheckoutRestartReason } from "../checkout/booking-problem";
import type { BookingQueryViewError } from "../data/booking-query-error";
import {
  formatPragueTime,
  formatShortPragueDate,
  pragueTimeAt,
} from "../ui/prague-date-format";

export const familyTitle = (
  family: CustomerReservationFamily,
  locale: AppLocale
) =>
  ({
    cowork: m.booking_family_cowork_title,
    "meeting-room": m.booking_family_meeting_room_title,
    office: m.booking_family_office_title,
  })[family]({}, { locale });

/** The sentence for a failed booking catalog read. */
export const bookingQueryMessage = (
  error: BookingQueryViewError,
  locale: AppLocale
): string =>
  Match.value(error).pipe(
    Match.tag("SelectionInvalid", () =>
      m.booking_error_selection_invalid({}, { locale })
    ),
    Match.tag("DateOutOfRange", () =>
      m.booking_error_date_out_of_range({}, { locale })
    ),
    Match.tag("OfferingUnavailable", () =>
      m.booking_error_offering_unavailable({}, { locale })
    ),
    Match.tag("SlotUnavailable", () =>
      m.booking_restart_availability_changed({}, { locale })
    ),
    Match.orElse(
      (shared) =>
        sharedViewErrorMessage(shared, locale) ??
        m.account_error_unexpected({}, { locale })
    )
  );

type Sentence = (
  inputs: Record<never, never>,
  options: { readonly locale: AppLocale }
) => string;

/** The reason, and that the customer's earlier booking was released. */
const afterRelease =
  (reason: Sentence): Sentence =>
  (inputs, options) =>
    m.reservationFailedReleased({ reason: reason(inputs, options) }, options);

/** Why the booking started over, one sentence per group of reasons. */
export const restartMessage = (
  reason: CheckoutRestartReason,
  locale: AppLocale
) =>
  ({
    hold_expired: m.booking_restart_hold_expired_body,
    availability_changed: m.booking_restart_availability_changed,
    earlier_booking_released: m.reservationEditUnavailableReleased,
    entry_pack_unavailable: m.booking_pass_unavailable,
    entry_pack_unavailable_released: afterRelease(m.booking_pass_unavailable),
    checkout_conflict: m.booking_restart_availability_changed,
    // The same choice may still be free, so this says only to try again.
    checkout_conflict_released: afterRelease(
      m.booking_checkout_retry_service_unavailable
    ),
    reservation_ended: m.booking_restart_availability_changed,
    quote_expired: m.booking_restart_price_changed,
    quote_expired_released: afterRelease(m.booking_restart_price_changed),
    offer_replaced: m.booking_restart_price_changed,
    selection_invalid: m.booking_restart_selection_unavailable,
    date_out_of_range: m.booking_restart_selection_unavailable,
    offering_unavailable: m.booking_restart_selection_unavailable,
    checkout_not_found: m.booking_restart_checkout_not_found,
  })[reason]({}, { locale });

/** The restart notice's title, for the restart the boards name. */
export const restartTitle = (
  reason: CheckoutRestartReason,
  locale: AppLocale
): string | undefined =>
  reason === "hold_expired"
    ? m.booking_hold_ended_title({}, { locale })
    : undefined;

const endOfDay = "24:00";

const timeOfDayPattern = /^(?:(?:[01]\d|2[0-3]):[0-5]\d|24:00)$/;

/**
 * The Workspace may send a notice's time as a Prague time of day or as an
 * instant. Undefined when it is neither, since formatting it would throw.
 */
const noticeTimeOfDay = (time: string): string | undefined => {
  if (timeOfDayPattern.test(time)) return time;
  const instant = new Date(time.includes("T") ? time : Number.NaN);
  return Number.isNaN(instant.getTime()) ? undefined : pragueTimeAt(instant);
};

/** A notice that ends at midnight reads 24:00 on a 24-hour clock; a 12-hour clock writes its own midnight. */
const formatNoticeEnd = (time: string, locale: AppLocale) => {
  if (time !== endOfDay && time !== "00:00")
    return formatPragueTime(time, locale);
  return formatPragueTime("13:00", locale).includes("13")
    ? endOfDay
    : formatPragueTime("00:00", locale);
};

/** A notice as a sentence, without its hours when either time is unreadable. */
const availabilityNoticeMessage = (
  { startsAt, endsAt, summary }: CustomerAvailability["notices"][number],
  locale: AppLocale
) => {
  const start = noticeTimeOfDay(startsAt);
  const end = noticeTimeOfDay(endsAt);
  if (start === undefined || end === undefined)
    return summary === undefined
      ? m.booking_calendar_notice_without_hours({}, { locale })
      : m.booking_calendar_notice_with_summary_without_hours(
          { summary },
          { locale }
        );
  const times = {
    start: formatPragueTime(start, locale),
    end: formatNoticeEnd(end, locale),
  };
  return summary === undefined
    ? m.booking_calendar_notice({ ...times }, { locale })
    : m.booking_calendar_notice_with_summary({ ...times, summary }, { locale });
};

/**
 * The Google Calendar limitations on the booked days as sentences, each led
 * by its day when they cover several. Undefined when there are none.
 */
export const availabilityNoticesMessage = (
  notices: CustomerAvailability["notices"],
  locale: AppLocale
): string | undefined => {
  const severalDays = notices.some(({ date }) => date !== notices[0]?.date);
  return (
    notices
      .map((notice) => {
        const message = availabilityNoticeMessage(notice, locale);
        return severalDays
          ? `${formatShortPragueDate(notice.date, locale)}: ${message}`
          : message;
      })
      .join(" ") || undefined
  );
};
