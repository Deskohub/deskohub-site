import { bookingCalendarFile as serializeBookingCalendar } from "@deskohub/reservation";
import type { CustomerReservationOrderId } from "@deskohub/workspace-customer-api";
import { DateTime, Effect } from "effect";
import { Atom } from "effect/reactivity";
import { customerDataRuntime } from "../../customer-api/customer-data-runtime";
import { shareTemporaryFile } from "../../customer-api/share-temporary-file";

/** A booking as a calendar event. */
export interface BookingEvent {
  readonly orderId: CustomerReservationOrderId;
  readonly title: string;
  readonly start: DateTime.Utc;
  /** Exclusive, as the booking's end. */
  readonly end: DateTime.Utc;
  readonly location: string | undefined;
}

/**
 * The booking as an iCalendar file with one event, in UTC. Its UID is the
 * order's, so importing it again updates the same event.
 */
export const bookingCalendarFile = (
  event: BookingEvent,
  now: DateTime.Utc
): string =>
  serializeBookingCalendar(
    {
      uid: event.orderId,
      title: event.title,
      start: DateTime.formatIso(event.start),
      end: DateTime.formatIso(event.end),
      location: event.location,
    },
    DateTime.formatIso(now)
  );

/** Hands the booking's calendar event to the share sheet (a download on the web). */
export const shareBookingEvent = (event: BookingEvent) =>
  Effect.flatMap(DateTime.now, (now) =>
    shareTemporaryFile({
      name: `reservation-${event.orderId}.ics`,
      mimeType: "text/calendar",
      bytes: new TextEncoder().encode(bookingCalendarFile(event, now)),
    })
  );

/** The booking's calendar share action and its last outcome. */
export const calendarShareAtom = Atom.family(
  (_orderId: CustomerReservationOrderId) =>
    customerDataRuntime.fn((event: BookingEvent) => shareBookingEvent(event))
);
