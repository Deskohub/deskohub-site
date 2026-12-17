import type { DotyposTable } from "@deskohub/dotypos";
import type { InvalidDotyposTableSeats } from "@deskohub/workspace-backend/features/checkout/backend/reservation/workspace-table-selection";
import { getOpenSpaceServiceDay } from "@deskohub/workspace-domain/features/reservation/open-space-hours";
import {
  getTouchedWorkspaceDateBounds,
  getWorkspaceDate,
} from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type { ReservationInterval } from "@deskohub/workspace-domain/features/reservation/reservation-interval";
import {
  tableDurationMinutesSchema,
  tableReservationSlotMinutes,
} from "@deskohub/workspace-domain/features/reservation/table-reservation-product";
import { isTableReservationBookable } from "@deskohub/workspace-domain/features/reservation/table-reservation-time";
import type { TableSlotsAvailability } from "@deskohub/workspace-domain/features/reservation/workspace-availability";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  getPlainDatesBetween,
  localTimeSchema,
  plainDateSpanToInstants,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Option, Result, Schema } from "effect";
import {
  createTeamTableAvailabilityChecker,
  planTeamTable,
  type TeamTableBooking,
} from "./team-table-plan";

type Inventory = {
  readonly tables: readonly DotyposTable[];
  readonly bookings: readonly TeamTableBooking[];
  readonly fullyOccupiedDates: ReadonlySet<string>;
  readonly now: Temporal.Instant;
};

type LocalTime = typeof localTimeSchema.Type;

const dayMinutes = 24 * 60;
const slotsPerDay = dayMinutes / tableReservationSlotMinutes;

const resolveLocalInstant = Option.liftThrowable(
  (value: Temporal.PlainDateTime) =>
    value
      .toZonedDateTime(workspaceSiteConstants.location.timeZone, {
        disambiguation: "reject",
      })
      .toInstant()
);

const slotTime = (minutes: number) => {
  const withinDay = minutes % dayMinutes;
  const hours = String(Math.floor(withinDay / 60)).padStart(2, "0");
  const mins = String(withinDay % 60).padStart(2, "0");
  return localTimeSchema.make(`${hours}:${mins}`);
};

let cachedDaySlotTimes: readonly LocalTime[] | undefined;

const getDaySlotTimes = (): readonly LocalTime[] => {
  cachedDaySlotTimes ??= Array.from({ length: slotsPerDay }, (_, index) =>
    slotTime(index * tableReservationSlotMinutes)
  );
  return cachedDaySlotTimes;
};

const resolveSlot = (
  date: Temporal.PlainDate,
  index: number,
  now: Temporal.Instant,
  cutoff?: Temporal.PlainDateTime
) => {
  const minutes = index * tableReservationSlotMinutes;
  const local = date.toPlainDateTime(
    new Temporal.PlainTime(Math.floor(minutes / 60), minutes % 60)
  );
  const instant = Option.getOrUndefined(resolveLocalInstant(local));
  // A rejected wall time is cached as null. Only an unvisited index is undefined.
  if (!instant) return null;
  return {
    instant,
    epochMilliseconds: instant.epochMilliseconds,
    canEnd:
      Temporal.Instant.compare(instant, now) > 0 &&
      (!cutoff || Temporal.PlainDateTime.compare(local, cutoff) <= 0),
  };
};

// The calendar usually needs just two boundaries. A full slot list reuses
// each boundary many times, including missing or ambiguous Prague times.
const createSlotLookup = (
  date: Temporal.PlainDate,
  now: Temporal.Instant,
  { nextDate, nextCutoff }: ReturnType<typeof getSlotBounds>
) => {
  const slots: ReturnType<typeof resolveSlot>[] = [];
  return (index: number) => {
    const cached = slots[index];
    if (cached !== undefined) return cached;
    const slot =
      index < slotsPerDay
        ? resolveSlot(date, index, now)
        : resolveSlot(nextDate, index - slotsPerDay, now, nextCutoff);
    slots[index] = slot;
    return slot;
  };
};

export const planAvailableTeamTable = (
  inventory: Inventory,
  interval: ReservationInterval,
  seats: number
) => {
  const window = {
    startsAt: Temporal.Instant.from(interval.startsAt),
    endsAt: Temporal.Instant.from(interval.endsAt),
  };
  const { first, last } = getTouchedWorkspaceDateBounds(window);
  if (
    !isTableReservationBookable(interval, inventory.now) ||
    getPlainDatesBetween(first, last).some((date) =>
      inventory.fullyOccupiedDates.has(date.toString())
    )
  )
    return Result.succeed(undefined);
  return planTeamTable({ ...inventory, window, seats });
};

const serviceDayCutoff = (date: Temporal.PlainDate) => {
  const cutoff = Temporal.PlainDateTime.from(
    getOpenSpaceServiceDay(date).endsAt
  );
  return cutoff.toPlainDate().equals(date) ? cutoff : undefined;
};

const canBookOnDate = (inventory: Inventory, date: Temporal.PlainDate) => {
  const today = getWorkspaceDate(inventory.now);
  return (
    Temporal.PlainDate.compare(date, today) >= 0 &&
    Temporal.PlainDate.compare(date, today.add({ months: 6 })) <= 0 &&
    !inventory.fullyOccupiedDates.has(date.toString())
  );
};

const getSlotBounds = (
  inventory: Inventory,
  date: Temporal.PlainDate,
  cutoff: Temporal.PlainDateTime | undefined
) => {
  const nextDate = date.add({ days: 1 });
  const lastMinute = cutoff ? cutoff.hour * 60 + cutoff.minute : dayMinutes;
  const allowOvernight =
    !cutoff && !inventory.fullyOccupiedDates.has(nextDate.toString());
  return {
    lastSlotIndex: Math.floor(lastMinute / tableReservationSlotMinutes),
    nextDate,
    allowOvernight,
    nextCutoff: allowOvernight ? serviceDayCutoff(nextDate) : undefined,
    inventoryThrough: cutoff ? date : nextDate,
  };
};

const createDayChecker = (
  inventory: Inventory,
  seats: number,
  startsOn: Temporal.PlainDate,
  endsOn: Temporal.PlainDate
) => {
  const { startsAt, endsAt } = plainDateSpanToInstants({
    startsOn,
    endsOn,
    timeZone: workspaceSiteConstants.location.timeZone,
  });
  // Keep each overlapping record's full interval for repack destination checks.
  const bookings = inventory.bookings.filter(
    ({ interval }) =>
      !interval ||
      (Temporal.Instant.compare(interval.startsAt, endsAt) < 0 &&
        Temporal.Instant.compare(interval.endsAt, startsAt) > 0)
  );
  return createTeamTableAvailabilityChecker({
    tables: inventory.tables,
    bookings,
    seats,
    now: inventory.now,
  });
};

const isSlotDuration = Schema.is(tableDurationMinutesSchema);

const bookableEndInstant = (
  startMilliseconds: number,
  end: ReturnType<typeof resolveSlot>
) => {
  if (!end?.canEnd) return;
  const minutes = (end.epochMilliseconds - startMilliseconds) / 60_000;
  return isSlotDuration(minutes) ? end.instant : undefined;
};

export const evaluateTeamTableDay = (
  inventory: Inventory,
  date: Temporal.PlainDate,
  seats: number,
  firstAvailableSlotOnly = false
): Result.Result<
  Pick<
    TableSlotsAvailability,
    "usableFrom" | "usableUntil" | "availableStarts" | "availableEndsByStart"
  >,
  InvalidDotyposTableSeats
> => {
  const cutoff = serviceDayCutoff(date);
  const availableStarts: LocalTime[] = [];
  const availableEndsByStart: {
    startTime: LocalTime;
    endTimes: LocalTime[];
  }[] = [];
  const response = {
    usableFrom: localTimeSchema.make("00:00"),
    usableUntil: cutoff
      ? localTimeSchema.make(
          cutoff.toPlainTime().toString({ smallestUnit: "minute" })
        )
      : null,
    availableStarts,
    availableEndsByStart,
  };
  if (!canBookOnDate(inventory, date)) return Result.succeed(response);

  const bounds = getSlotBounds(inventory, date, cutoff);
  const checker = createDayChecker(
    inventory,
    seats,
    date,
    bounds.inventoryThrough
  );
  if (Result.isFailure(checker)) return Result.fail(checker.failure);

  const canPlan = checker.success;
  const { lastSlotIndex, allowOvernight } = bounds;
  const slotAt = createSlotLookup(date, inventory.now, bounds);
  const daySlotTimes = getDaySlotTimes();
  const endTimesFor = (startIndex: number) => {
    const endTimes: LocalTime[] = [];
    const start = slotAt(startIndex);
    if (!start) return Result.succeed(endTimes);
    // An exclusive end at midnight does not occupy the following date.
    const maxEndIndex = allowOvernight
      ? startIndex + slotsPerDay
      : lastSlotIndex;
    for (
      let endIndex = startIndex + 1;
      endIndex <= maxEndIndex;
      endIndex += 1
    ) {
      const endsAt = bookableEndInstant(
        start.epochMilliseconds,
        slotAt(endIndex)
      );
      if (!endsAt) continue;

      const available = canPlan({ startsAt: start.instant, endsAt });
      if (Result.isFailure(available)) return Result.fail(available.failure);
      // Extending the same start only adds occupancy and move constraints.
      if (!available.success) break;

      const endTime = daySlotTimes[endIndex % slotsPerDay];
      if (endTime) endTimes.push(endTime);
      if (firstAvailableSlotOnly) break;
    }
    return Result.succeed(endTimes);
  };

  for (let startIndex = 0; startIndex < lastSlotIndex; startIndex += 1) {
    const startTime = daySlotTimes[startIndex];
    if (!startTime) continue;
    const ends = endTimesFor(startIndex);
    if (Result.isFailure(ends)) return Result.fail(ends.failure);
    if (ends.success.length === 0) continue;

    availableStarts.push(startTime);
    availableEndsByStart.push({ startTime, endTimes: ends.success });
    if (firstAvailableSlotOnly) break;
  }
  return Result.succeed(response);
};
