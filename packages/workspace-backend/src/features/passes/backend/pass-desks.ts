import {
  type DotyposCustomerId,
  type DotyposReservation,
  type DotyposReservationId,
  DotyposService,
  type DotyposTable,
  type DotyposTableId,
} from "@deskohub/dotypos";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import type { PlainDate } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  asc,
  eq,
  inArray,
  isNotNull,
  lt,
  ne,
  notInArray,
  sql,
} from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceDatabase } from "../../../db/database.service";
import { passPurchases, workspaceReservations } from "../../../db/schema";
import { catchRecoverableCause } from "../../../shared/recoverable-cause";
import { AdvisoryAvailabilityInventory } from "../../reservation/backend/availability-inventory";
import { isAttachedPassDayBooking } from "./match-unlimited-pass-day-hold";
import {
  endedPassDayStates,
  passDayBookedOn,
  readPassDayBookings,
} from "./settle-unlimited-pass-days";

/** What Workspace stores about where a pass day sits. */
type StoredPassDay = {
  readonly serviceDate: PlainDate;
  readonly passDayTableId: DotyposTableId;
  readonly dotyposReservationId: DotyposReservationId | null;
  readonly dotyposCustomerId: DotyposCustomerId;
};

type PassDayBookings = ReadonlyMap<string, DotyposReservation>;

/**
 * The live booking of a pass day that is still the member's, on any date. None
 * when staff cancelled it or gave it to another customer.
 */
const getMemberBooking = (
  { dotyposReservationId, dotyposCustomerId }: StoredPassDay,
  bookings: PassDayBookings
): DotyposReservation | undefined => {
  const booking =
    dotyposReservationId === null
      ? undefined
      : bookings.get(dotyposReservationId);
  return dotyposReservationId !== null &&
    booking !== undefined &&
    booking.status !== "CANCELLED" &&
    isAttachedPassDayBooking(booking, {
      reservationId: dotyposReservationId,
      customerId: dotyposCustomerId,
    })
    ? booking
    : undefined;
};

/**
 * The table the member has on a pass day's own date. Once the day has a
 * booking number, staff may move it, so Dotypos decides. The stored table
 * counts only before that, and while staff leave the booking without a table.
 * None when the member has no booking on that date.
 */
export const getPassDayTableId = (
  day: StoredPassDay,
  bookings: PassDayBookings
): DotyposTableId | undefined => {
  if (!day.dotyposReservationId) return day.passDayTableId;
  const booking = getMemberBooking(day, bookings);
  if (!booking || passDayBookedOn(day, booking) !== day.serviceDate)
    return undefined;
  return booking._tableId ?? day.passDayTableId;
};

/**
 * The desks a continued pass should keep, best first: the last day's desk,
 * where the member sits when the new days begin, then the pass's other desks
 * from the most recent. The desks Workspace booked come last, because staff may
 * have moved every day to a table that can't be sold for the pass. Only days
 * the member still has count. `days` are in date order.
 */
export const getPassDesksToKeep = (
  days: readonly StoredPassDay[],
  bookings: PassDayBookings
): readonly DotyposTableId[] => {
  const latestFirst = days.toReversed();
  return [
    ...new Set([
      ...latestFirst.flatMap((day) => getPassDayTableId(day, bookings) ?? []),
      ...latestFirst.flatMap((day) =>
        !day.dotyposReservationId || getMemberBooking(day, bookings)
          ? day.passDayTableId
          : []
      ),
    ]),
  ];
};

/** The days with an assigned desk that each pass still covers, in date order. */
const readDeskDays = Effect.fnUntraced(function* (passIds: readonly OrderId[]) {
  const { db } = yield* WorkspaceDatabase;
  if (passIds.length === 0) return new Map<OrderId, StoredPassDay[]>();
  const rows = yield* db
    .select({
      passId: passPurchases.id,
      serviceDate: workspaceReservations.serviceDate,
      passDayTableId: workspaceReservations.passDayTableId,
      dotyposReservationId: workspaceReservations.dotyposReservationId,
      dotyposCustomerId: workspaceReservations.dotyposCustomerId,
    })
    .from(workspaceReservations)
    .innerJoin(
      passPurchases,
      eq(passPurchases.id, workspaceReservations.passId)
    )
    .where(
      and(
        inArray(passPurchases.id, passIds),
        ne(passPurchases.tier, "open-space"),
        isNotNull(workspaceReservations.passDayTableId),
        notInArray(workspaceReservations.reservationState, [
          ...endedPassDayStates,
        ]),
        lt(
          workspaceReservations.serviceDate,
          sql`coalesce(${passPurchases.accessEndsOn}, ${passPurchases.validUntil})`
        )
      )
    )
    .orderBy(asc(workspaceReservations.serviceDate));
  return Map.groupBy(
    rows.flatMap(({ serviceDate, passDayTableId, ...row }) =>
      serviceDate && passDayTableId
        ? [{ ...row, serviceDate, passDayTableId }]
        : []
    ),
    ({ passId }) => passId
  );
});

const bookingIds = (days: readonly StoredPassDay[]) =>
  days.flatMap(({ dotyposReservationId }) => dotyposReservationId ?? []);

/**
 * The desks an extension or renewal of this pass should keep, best first.
 * Fails when Dotypos still cannot be read after retries, so no new days are
 * booked on a guess.
 */
export const readPassDesksToKeep = Effect.fn("readPassDesksToKeep")(function* (
  passId: OrderId
) {
  const days = (yield* readDeskDays([passId])).get(passId) ?? [];
  return getPassDesksToKeep(
    days,
    yield* readPassDayBookings(bookingIds(days), { retried: true })
  );
});

/**
 * Names one desk of each pass. A pass is left out when Dotypos cannot say
 * which desk it is or what the desk is called: no desk is better than a desk
 * the member was moved away from.
 */
const readDeskLabels = Effect.fn("readPassDeskLabels")(
  function* (
    passIds: readonly OrderId[],
    /** The days to look at, most wanted first. */
    preferredDays: (days: readonly StoredPassDay[]) => readonly StoredPassDay[],
    readTables: Effect.Effect<readonly DotyposTable[], unknown>
  ) {
    const passes = [...(yield* readDeskDays(passIds))].map(
      ([passId, days]) => [passId, preferredDays(days)] as const
    );
    if (passes.length === 0) return new Map<OrderId, string>();
    const { tables, bookings } = yield* Effect.all(
      {
        tables: readTables,
        bookings: readPassDayBookings(
          passes.flatMap(([, days]) => bookingIds(days))
        ),
      },
      { concurrency: "unbounded" }
    );
    const names = new Map(tables.map(({ id, name }) => [id, name?.trim()]));
    return new Map(
      passes.flatMap(([passId, days]) => {
        const [desk] = days.flatMap(
          (day) => getPassDayTableId(day, bookings) ?? []
        );
        const label = desk && names.get(desk);
        return label ? [[passId, label] as const] : [];
      })
    );
  },
  Effect.timeout("3 seconds"),
  catchRecoverableCause(() =>
    Effect.logWarning("Pass desks could not be read").pipe(
      Effect.as(new Map<OrderId, string>())
    )
  )
);

/**
 * The desk each pass gives its holder next: today's, else the next day's. An
 * ended pass keeps its last day's desk.
 */
export const readNextPassDeskLabels = (
  passIds: readonly OrderId[],
  today: PlainDate
) =>
  Effect.flatMap(AdvisoryAvailabilityInventory, ({ tables }) =>
    readDeskLabels(
      passIds,
      (days) => {
        const upcoming = days.filter(({ serviceDate }) => serviceDate >= today);
        return upcoming.length > 0 ? upcoming : days.slice(-1);
      },
      tables
    )
  );

/** The desk of the pass's last day, which an extension keeps when it is free. */
export const readLastPassDeskLabel = (passId: OrderId) =>
  Effect.map(
    Effect.flatMap(AdvisoryAvailabilityInventory, ({ tables }) =>
      readDeskLabels([passId], (days) => days.toReversed(), tables)
    ),
    (labels) => labels.get(passId)
  );

/** The desk a new pass starts at, for its receipt. */
export const readFirstPassDeskLabel = (passId: OrderId) =>
  Effect.map(
    Effect.flatMap(DotyposService, (dotypos) =>
      readDeskLabels([passId], (days) => days, dotypos.getTables())
    ),
    (labels) => labels.get(passId)
  );
