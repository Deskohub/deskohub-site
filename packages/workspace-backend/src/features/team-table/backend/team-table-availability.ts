import type { DotyposTable } from "@deskohub/dotypos";
import type { InvalidDotyposTableSeats } from "@deskohub/workspace-backend/features/checkout/backend/reservation/workspace-table-selection";
import { getOpenSpaceServiceDay } from "@deskohub/workspace-domain/features/reservation/open-space-hours";
import {
  getTouchedWorkspaceDateBounds,
  getWorkspaceDate,
} from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type { ReservationInterval } from "@deskohub/workspace-domain/features/reservation/reservation-interval";
import { tableReservationSlotMinutes } from "@deskohub/workspace-domain/features/reservation/table-reservation-product";
import { isTableReservationBookable } from "@deskohub/workspace-domain/features/reservation/table-reservation-time";
import type { TableSlotsAvailability } from "@deskohub/workspace-domain/features/reservation/workspace-availability";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  getPlainDatesBetween,
  localTimeSchema,
  plainDateSpanToInstants,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import { Option, Result } from "effect";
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

const resolveDaySlots = (date: Temporal.PlainDate) =>
  Array.from({ length: slotsPerDay }, (_, index) => {
    const minutes = index * tableReservationSlotMinutes;
    const local = date.toPlainDateTime(
      new Temporal.PlainTime(Math.floor(minutes / 60), minutes % 60)
    );
    return {
      local,
      instant: Option.getOrUndefined(resolveLocalInstant(local)),
    };
  });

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
  const serviceDay = getOpenSpaceServiceDay(date);
  const cutoff = Temporal.PlainDateTime.from(serviceDay.endsAt);
  const usableUntil = cutoff.toPlainDate().equals(date)
    ? localTimeSchema.make(
        cutoff.toPlainTime().toString({ smallestUnit: "minute" })
      )
    : null;
  const response: {
    usableFrom: LocalTime;
    usableUntil: LocalTime | null;
    availableStarts: LocalTime[];
    availableEndsByStart: { startTime: LocalTime; endTimes: LocalTime[] }[];
  } = {
    usableFrom: localTimeSchema.make("00:00"),
    usableUntil,
    availableStarts: [],
    availableEndsByStart: [],
  };
  const today = getWorkspaceDate(inventory.now);
  if (
    Temporal.PlainDate.compare(date, today) < 0 ||
    Temporal.PlainDate.compare(date, today.add({ months: 6 })) > 0 ||
    inventory.fullyOccupiedDates.has(date.toString())
  )
    return Result.succeed(response);

  const nextDate = date.add({ days: 1 });
  const { startsAt, endsAt } = plainDateSpanToInstants({
    startsOn: date,
    endsOn: usableUntil ? date : nextDate,
    timeZone: workspaceSiteConstants.location.timeZone,
  });
  // Keep each overlapping record's full interval for repack destination checks.
  const bookings = inventory.bookings.filter(
    ({ interval }) =>
      !interval ||
      (Temporal.Instant.compare(interval.startsAt, endsAt) < 0 &&
        Temporal.Instant.compare(interval.endsAt, startsAt) > 0)
  );
  const checker = createTeamTableAvailabilityChecker({
    tables: inventory.tables,
    bookings,
    seats,
    now: inventory.now,
  });
  if (Result.isFailure(checker)) return Result.fail(checker.failure);
  const canPlan = checker.success;

  const lastMinute = usableUntil
    ? cutoff.hour * 60 + cutoff.minute
    : dayMinutes;
  const lastSlotIndex = Math.floor(lastMinute / tableReservationSlotMinutes);
  const daySlotTimes = getDaySlotTimes();
  const dateSlots = resolveDaySlots(date);
  const nextDateSlots = usableUntil ? undefined : resolveDaySlots(nextDate);
  const nextDateOccupied = inventory.fullyOccupiedDates.has(
    nextDate.toString()
  );
  const nextCutoff = usableUntil
    ? undefined
    : Temporal.PlainDateTime.from(getOpenSpaceServiceDay(nextDate).endsAt);
  const nextCutoffApplies = nextCutoff?.toPlainDate().equals(nextDate) ?? false;

  for (let startIndex = 0; startIndex < lastSlotIndex; startIndex += 1) {
    const startBoundary = dateSlots[startIndex];
    if (!startBoundary?.instant) continue;

    const startTime = daySlotTimes[startIndex];
    if (!startTime) continue;

    const endTimes: LocalTime[] = [];
    const maxEndIndex = usableUntil ? lastSlotIndex : startIndex + slotsPerDay;
    for (
      let endIndex = startIndex + 1;
      endIndex <= maxEndIndex;
      endIndex += 1
    ) {
      const endBoundary =
        endIndex < slotsPerDay
          ? dateSlots[endIndex]
          : nextDateSlots?.[endIndex - slotsPerDay];
      if (!endBoundary?.instant) continue;

      const durationMinutes =
        (endBoundary.instant.epochMilliseconds -
          startBoundary.instant.epochMilliseconds) /
        60_000;
      if (
        !Number.isInteger(durationMinutes) ||
        durationMinutes < tableReservationSlotMinutes ||
        durationMinutes > dayMinutes ||
        durationMinutes % tableReservationSlotMinutes !== 0
      )
        continue;

      const touchesNextDate = endIndex > slotsPerDay;
      if (
        touchesNextDate &&
        nextCutoffApplies &&
        nextCutoff &&
        Temporal.PlainDateTime.compare(endBoundary.local, nextCutoff) > 0
      )
        continue;

      if (Temporal.Instant.compare(endBoundary.instant, inventory.now) <= 0)
        continue;

      if (touchesNextDate && nextDateOccupied) break;

      const available = canPlan({
        startsAt: startBoundary.instant,
        endsAt: endBoundary.instant,
      });
      if (Result.isFailure(available)) return Result.fail(available.failure);
      // Extending the same start only adds occupancy and move constraints.
      if (!available.success) break;

      const endTime = daySlotTimes[endIndex % slotsPerDay];
      if (endTime) endTimes.push(endTime);
      if (firstAvailableSlotOnly) break;
    }
    if (endTimes.length === 0) continue;
    response.availableStarts.push(startTime);
    response.availableEndsByStart.push({ startTime, endTimes });
    if (firstAvailableSlotOnly) break;
  }
  return Result.succeed(response);
};
