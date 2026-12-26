import type {
  DotyposReservation,
  DotyposReservationId,
  DotyposReservationInterval,
  DotyposTableId,
} from "@deskohub/dotypos";
import {
  type BookedInterval,
  decodeBookedReservation,
  isActiveReservation,
} from "@deskohub/workspace-backend/features/reservation/backend/booked-reservation";
import type { ReservationInterval } from "@deskohub/workspace-domain/features/reservation/reservation-interval";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { plainDateSpanToInstants } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Option } from "effect";
import type { ReservationRecord } from "../../../reservation/backend/reservation-record";

export const workspaceBookingSeatCount = 1;

/** An active Dotypos reservation's table hold, parsed once for occupancy. */
export type TableBooking = {
  readonly tableId: DotyposTableId;
  readonly startsAt: number;
  readonly endsAt: number;
  readonly seats: number;
  readonly exclusive?: true;
};

/** Epoch-millisecond bounds of an occupancy query, end exclusive. */
export type OccupancyWindow = {
  readonly startsAt: number;
  readonly endsAt: number;
};

/** Whole milliseconds that cover an interval, so rounding never frees a seat early. */
export const toOccupancyWindow = ({
  startsAt,
  endsAt,
}: BookedInterval): OccupancyWindow => ({
  startsAt: startsAt.epochMilliseconds,
  endsAt: Number((endsAt.epochNanoseconds + 999_999n) / 1_000_000n),
});

export const getWorkspaceTableOccupancyById = (
  reservations: readonly ReservationRecord[],
  input: ReservationInterval | Temporal.PlainDate
) =>
  getTableBookingOccupancyById(
    toTableBookings(reservations),
    getOccupancyWindow(input)
  );

/**
 * Keeps only reservations that hold a table: `NEW` or `CONFIRMED`, assigned to
 * a table, and with readable bounds. The bounds aren't checked for order.
 * Unreadable seat counts hold one seat.
 */
export const toTableBookings = (
  reservations: readonly ReservationRecord[]
): readonly TableBooking[] =>
  reservations.flatMap((reservation) => {
    if (!isActiveReservation(reservation)) return [];
    const tableId = reservation._tableId;
    if (!tableId) return [];

    const booked = decodeBookedReservation(reservation);
    return Option.all({ startsAt: booked.start, endsAt: booked.end }).pipe(
      Option.map((bounds) => ({
        tableId,
        ...toOccupancyWindow(bounds),
        seats: Option.getOrElse(booked.seats, () => 1),
      })),
      Option.toArray
    );
  });

/**
 * The most seats taken at the same time at one table. A seat is free again at
 * the instant its booking ends, so guests who follow each other share one. A
 * booking whose end doesn't follow its start counts the whole time.
 */
export const getPeakSeats = (
  bookings: readonly Pick<TableBooking, "startsAt" | "endsAt" | "seats">[]
) => {
  let taken = 0;
  const changes: { readonly at: number; readonly seats: number }[] = [];
  for (const { startsAt, endsAt, seats } of bookings) {
    if (endsAt <= startsAt) taken += seats;
    else changes.push({ at: startsAt, seats }, { at: endsAt, seats: -seats });
  }
  changes.sort((left, right) => left.at - right.at || left.seats - right.seats);

  let peak = taken;
  for (const { seats } of changes) {
    taken += seats;
    peak = Math.max(peak, taken);
  }
  return peak;
};

/**
 * The seats each table can't offer for a whole window. Only tables with a
 * booking in it have an entry. An exclusive booking takes every seat.
 *
 * This is a peak, so it can't be adjusted by adding or subtracting a booking's
 * seats. Count again from the changed bookings instead.
 */
export const getTableBookingOccupancyById = (
  bookings: readonly TableBooking[],
  window: OccupancyWindow
): ReadonlyMap<DotyposTableId, number> => {
  // Bookings that all touch one window and overlap in pairs share an instant
  // inside it, so the peak needs no clipping to the window.
  const overlapping = Map.groupBy(
    bookings.filter(
      ({ startsAt, endsAt }) =>
        startsAt < window.endsAt && endsAt > window.startsAt
    ),
    ({ tableId }) => tableId
  );

  return new Map(
    Array.from(
      overlapping,
      ([tableId, held]) =>
        [
          tableId,
          held.some(({ exclusive }) => exclusive)
            ? Number.POSITIVE_INFINITY
            : getPeakSeats(held),
        ] as const
    )
  );
};

export const getOccupancyWindow = (
  input: ReservationInterval | Temporal.PlainDate
): OccupancyWindow => {
  if (input instanceof Temporal.PlainDate) {
    const { startsAt, endsAt } = plainDateSpanToInstants({
      startsOn: input,
      endsOn: input,
      timeZone: workspaceSiteConstants.location.timeZone,
    });
    return {
      startsAt: startsAt.epochMilliseconds,
      endsAt: endsAt.epochMilliseconds,
    };
  }

  return {
    startsAt: Temporal.Instant.from(input.startsAt).epochMilliseconds,
    endsAt: Temporal.Instant.from(input.endsAt).epochMilliseconds,
  };
};

/** The Dotypos query interval of an occupancy window. */
export const getOccupancyWindowDates = (
  window: OccupancyWindow
): DotyposReservationInterval => ({
  startDate: new Date(window.startsAt),
  endDate: new Date(window.endsAt),
});

export const excludeDotyposReservationsById = <
  Reservation extends Pick<DotyposReservation, "id">,
>(
  reservations: readonly Reservation[],
  excludedDotyposReservationIds: readonly DotyposReservationId[]
): readonly Reservation[] => {
  if (excludedDotyposReservationIds.length === 0) return reservations;

  const excludedIds = new Set(excludedDotyposReservationIds);
  return reservations.filter((reservation) => !excludedIds.has(reservation.id));
};
