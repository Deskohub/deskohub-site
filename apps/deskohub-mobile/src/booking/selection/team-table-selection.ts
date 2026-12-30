import type {
  CustomerBookableDates,
  CustomerTeamTableCalendar,
  CustomerTeamTableSelection,
  CustomerTeamTableSlots,
} from "@deskohub/workspace-customer-api";
import type { DateChoice } from "./booking-selection";
import { type PragueDate, pragueDateTimeAt } from "./prague-date";
import type { ReservationPeople } from "./reservation-people";
import {
  type TablePeople,
  tableHeadcount,
  tablePeople,
} from "./team-table-people";

export interface TeamTableDraft {
  readonly seats: number;
  readonly date?: PragueDate | undefined;
  readonly startTime?: string | undefined;
  readonly endTime?: string | undefined;
  readonly people: TablePeople;
}

/** What a link asks the Team Table screen to open on. */
export interface TeamTableOpening {
  readonly selection?: CustomerTeamTableSelection | undefined;
  readonly date?: PragueDate | undefined;
  readonly seats: number;
}

/**
 * The part of a link's Team Table that can still be booked: a day outside the
 * calendar is dropped with its times, and a party larger than any table opens
 * as the smallest party.
 */
export const bookableTeamTableOpening = (
  {
    selection,
    date,
    seats,
  }: Pick<TeamTableOpening, "selection" | "date"> & {
    readonly seats?: number | undefined;
  },
  {
    maxSeats,
    bookableDates: { earliest, latest },
  }: {
    readonly maxSeats: number;
    readonly bookableDates: CustomerBookableDates;
  }
): TeamTableOpening => {
  const bookable = (day: PragueDate) => day >= earliest && day <= latest;
  return {
    selection:
      selection && selection.seats <= maxSeats && bookable(selection.date)
        ? selection
        : undefined,
    date: date !== undefined && bookable(date) ? date : undefined,
    seats: seats !== undefined && seats <= maxSeats ? seats : 2,
  };
};

export const openingTeamTableDraft = (
  initialSeats: number,
  preselection?: CustomerTeamTableSelection,
  saved?: ReservationPeople,
  preselectedDate?: PragueDate
): TeamTableDraft => {
  const people = tablePeople(preselection?.seats ?? initialSeats, saved);
  if (preselection === undefined) {
    return {
      seats: initialSeats,
      ...(preselectedDate === undefined ? {} : { date: preselectedDate }),
      people,
    };
  }
  const { seats, date, startTime, endTime } = preselection;
  return { seats, date, startTime, endTime, people };
};

export const teamTableDates = (
  calendar: CustomerTeamTableCalendar | undefined,
  seats: number
): DateChoice | undefined =>
  calendar?.seats === seats
    ? {
        earliest: calendar.from,
        latest: calendar.to,
        unavailable: new Set(calendar.unavailableDates),
      }
    : undefined;

export const isTeamTableDateAvailable = (date: PragueDate, dates: DateChoice) =>
  date >= dates.earliest &&
  date <= dates.latest &&
  !dates.unavailable.has(date);

/** Keep the slot order from Workspace, including ends after midnight. */
export const teamTableSelection = (
  { seats, date, startTime, endTime, people }: TeamTableDraft,
  calendar: CustomerTeamTableCalendar | undefined,
  slots: CustomerTeamTableSlots | undefined,
  now: Date
) => {
  const dates = teamTableDates(calendar, seats);
  const pragueNow = pragueDateTimeAt(now);
  const dateAvailable =
    date !== undefined &&
    date >= pragueNow.date &&
    dates !== undefined &&
    isTeamTableDateAvailable(date, dates);
  const currentSlots =
    dateAvailable && slots?.date === date && slots?.seats === seats
      ? slots
      : undefined;
  // Workspace allows a start already in progress while its end is still ahead.
  const liveEnd = (start: string, end: string) =>
    date !== pragueNow.date ||
    end <= start ||
    Number(end.slice(0, 2)) * 60 + Number(end.slice(3)) >
      pragueNow.hour * 60 + pragueNow.minute;
  const endsByStart = new Map(
    currentSlots?.availableEndsByStart.map(({ startTime, endTimes }) => [
      startTime,
      endTimes,
    ])
  );
  const starts = (currentSlots?.availableStarts ?? []).filter((start) => {
    const lastEnd = endsByStart.get(start)?.at(-1);
    return lastEnd !== undefined && liveEnd(start, lastEnd);
  });
  const ends =
    startTime !== undefined && starts.includes(startTime)
      ? (endsByStart.get(startTime) ?? []).filter((end) =>
          liveEnd(startTime, end)
        )
      : [];
  const attendees = tableHeadcount(people);
  const hasAttendee = attendees >= 2;
  const withinCapacity = attendees <= seats;
  const selection: CustomerTeamTableSelection | undefined =
    date !== undefined &&
    startTime !== undefined &&
    endTime !== undefined &&
    ends.includes(endTime) &&
    withinCapacity &&
    hasAttendee
      ? { family: "table", seats: attendees, date, startTime, endTime }
      : undefined;
  return {
    dates,
    dateAvailable,
    starts,
    ends,
    withinCapacity,
    hasAttendee,
    selection,
  };
};
