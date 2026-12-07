import { tableMinimumSeats } from "@deskohub/workspace-domain/features/reservation/table-reservation-product";
import {
  getTableReservationInterval,
  isTableReservationBookable,
  isTableReservationSlotTime,
} from "@/features/reservation/table-reservation-time";
import { getWorkspaceAvailabilityRange } from "@/features/reservation/workspace-availability";

export type TableBookingSelection = {
  readonly seats: number;
  readonly date: string;
  readonly startTime: string;
  readonly endTime: string;
};

type TableBookingWindow = {
  readonly today: string;
  readonly capacities: readonly number[];
  readonly now?: Temporal.Instant;
};

export const allTableSlotTimes: readonly string[] = Array.from(
  { length: 24 * 4 },
  (_, index) => {
    const hours = String(Math.floor(index / 4)).padStart(2, "0");
    const minutes = String((index % 4) * 15).padStart(2, "0");
    return `${hours}:${minutes}`;
  }
);

export const getTableEndTimeOptions = (
  startTime: string
): readonly string[] => {
  const startIndex = allTableSlotTimes.indexOf(startTime);
  if (startIndex < 0) return [];
  return [
    ...allTableSlotTimes.slice(startIndex + 1),
    ...allTableSlotTimes.slice(0, startIndex + 1),
  ];
};

export const getMaximumTeamTableCapacity = (capacities: readonly number[]) =>
  capacities.reduce((max, capacity) => Math.max(max, capacity), 0);

export const getTableBookingSelection = (
  linked: Partial<TableBookingSelection>,
  { today, capacities, now = Temporal.Now.instant() }: TableBookingWindow
): TableBookingSelection => {
  const { from, to } = getWorkspaceAvailabilityRange(today);
  const maxCapacity = getMaximumTeamTableCapacity(capacities);
  const defaultSeats = maxCapacity >= tableMinimumSeats ? tableMinimumSeats : 0;
  const seats =
    linked.seats !== undefined &&
    linked.seats >= tableMinimumSeats &&
    linked.seats <= maxCapacity
      ? linked.seats
      : defaultSeats;
  const date =
    linked.date && linked.date >= from && linked.date <= to
      ? linked.date
      : today;
  const startTime =
    (linked.seats === undefined || linked.seats === seats) &&
    linked.date === date &&
    linked.startTime &&
    isTableReservationSlotTime(linked.startTime)
      ? linked.startTime
      : "";
  const interval = linked.endTime
    ? getTableReservationInterval(date, startTime, linked.endTime)
    : null;
  if (interval && !isTableReservationBookable(interval, now)) {
    return { seats, date, startTime: "", endTime: "" };
  }
  const endTime = interval ? (linked.endTime ?? "") : "";
  return { seats, date, startTime, endTime };
};

export const getTableBookingTimes = (
  availability:
    | {
        readonly date: string;
        readonly seats: number;
        readonly availableStarts: readonly string[];
        readonly availableEndsByStart: readonly {
          readonly startTime: string;
          readonly endTimes: readonly string[];
        }[];
      }
    | null
    | undefined,
  { date, seats, startTime }: TableBookingSelection
) => {
  if (availability?.date !== date || availability.seats !== seats) {
    return { startTimes: [], endTimes: [] };
  }
  return {
    startTimes: availability.availableStarts,
    endTimes:
      availability.availableEndsByStart.find(
        (entry) => entry.startTime === startTime
      )?.endTimes ?? [],
  };
};
