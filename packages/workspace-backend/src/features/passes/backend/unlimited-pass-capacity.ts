import {
  type DotyposReservationId,
  DotyposService,
  type DotyposTableId,
} from "@deskohub/dotypos";
import {
  type WorkspaceProductMonitorOption,
  workspaceProductMonitorOptions,
} from "@deskohub/workspace-domain/features/checkout/product-catalog";
import type { OrderId } from "@deskohub/workspace-domain/features/order/order";
import { unlimitedPassDays } from "@deskohub/workspace-domain/features/passes/pass-offer";
import {
  getCoworkReservationInterval,
  isCoworkOpenSpaceDayCutoffReached,
} from "@deskohub/workspace-domain/features/reservation/cowork-reservation-time";
import { getCurrentWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import type { ReservationInterval } from "@deskohub/workspace-domain/features/reservation/reservation-interval";
import { getPlainDatesBetween } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Array as Arr, Data, Effect } from "effect";
import { WorkspaceLockSections } from "../../../db/workspace-locks";
import {
  excludeDotyposReservationsById,
  getOccupancyWindow,
  getTableBookingOccupancyById,
} from "../../checkout/backend/reservation/workspace-table-occupancy";
import {
  decodeTableCandidates,
  getWorkspaceTableCandidatesByPredicate,
  hasCandidateCapacity,
  isWorkspaceCoworkTableCandidate,
  selectOpenSpaceTableFromCandidates,
  selectWorkspaceTableFromCandidates,
  type WorkspaceCoworkTableCandidateQuery,
  type WorkspaceTableCandidate,
} from "../../checkout/backend/reservation/workspace-table-selection";
import {
  getFullyOccupiedCalendarDates,
  makeProviderInventory,
} from "../../reservation/backend/availability-inventory";
import { WorkspaceReservationRepository } from "../../reservation/backend/workspace-reservation.repository";
import {
  getBookingsWithCapacityClaims,
  observeCapacityInventory,
} from "./pass-day-capacity-bookings";

export type UnlimitedPassCapacitySelection =
  | { readonly tier: "open-space" | "reserved-desk" }
  | {
      readonly tier: "reserved-desk-workstation";
      readonly monitorOption: WorkspaceProductMonitorOption;
    };

type UnlimitedPassDay = {
  readonly serviceDate: Temporal.PlainDate;
  readonly tableId: DotyposTableId;
  readonly interval: ReservationInterval;
};

export type UnlimitedPassCapacityPlan = {
  readonly days: readonly UnlimitedPassDay[];
  readonly pinnedDesk: Pick<
    WorkspaceTableCandidate["table"],
    "id" | "name"
  > | null;
};

class UnlimitedPassCapacityUnavailable extends Data.TaggedError(
  "UnlimitedPassCapacityUnavailable"
)<{
  readonly blockingDates: readonly Temporal.PlainDate[];
  readonly reason: "day-unavailable" | "no-common-desk";
}> {}

class InvalidUnlimitedStartRange extends Data.TaggedError(
  "InvalidUnlimitedStartRange"
)<{
  readonly message: string;
}> {}

export const unlimitedStartRangeMaxDays = 62;

const getCapacityQuery = (
  selection: UnlimitedPassCapacitySelection
): WorkspaceCoworkTableCandidateQuery =>
  selection.tier === "reserved-desk-workstation"
    ? { entryTier: "reserved-desk", monitorOption: selection.monitorOption }
    : { entryTier: selection.tier };

const loadUnlimitedInventory = Effect.fn("loadUnlimitedInventory")(function* (
  dates: Arr.NonEmptyReadonlyArray<Temporal.PlainDate>,
  now: Temporal.Instant,
  {
    supersededOrderIds,
    abandonedOrderIds,
    lostReservationIds,
  }: {
    readonly supersededOrderIds?: ReadonlySet<OrderId>;
    readonly abandonedOrderIds?: ReadonlySet<OrderId>;
    readonly lostReservationIds?: ReadonlySet<DotyposReservationId>;
  } = {}
) {
  const dotypos = yield* DotyposService;
  const inventory = yield* makeProviderInventory;
  const workspaceReservations = yield* WorkspaceReservationRepository;
  const first = Arr.headNonEmpty(dates);
  const last = Arr.lastNonEmpty(dates);
  // Read intents before the provider list so a concurrent attach cannot
  // disappear between a stale provider list and a later local-state read.
  const [intents, localTableClaims] = yield* Effect.all([
    workspaceReservations.selectPendingPassDayCapacity({ first, last }),
    workspaceReservations.selectLocalTableCapacity({ first, last }),
  ]);

  const reads = yield* Effect.all(
    {
      tables: inventory.tables,
      observations: observeCapacityInventory(
        workspaceReservations,
        dotypos.getReservationsByIds,
        inventory.listActiveReservationsOverlapping({
          startDate: new Date(
            getOccupancyWindow(
              getCoworkReservationInterval("reserved-desk", first.toString())
            ).startsAt
          ),
          endDate: new Date(
            getOccupancyWindow(
              getCoworkReservationInterval("reserved-desk", last.toString())
            ).endsAt
          ),
        }),
        intents.filter(({ passId, providerReservationId }) =>
          providerReservationId
            ? !lostReservationIds?.has(providerReservationId)
            : !abandonedOrderIds?.has(passId)
        )
      ),
      limitations: inventory.listLimitations({
        from: first.toString(),
        to: last.toString(),
      }),
      expiredIds: workspaceReservations.selectExpiredHoldDotyposReservationIds({
        now,
      }),
    },
    { concurrency: "unbounded", mode: "result" }
  );
  const observations = yield* Effect.fromResult(reads.observations);
  const expiredIds = yield* Effect.fromResult(reads.expiredIds);

  return {
    tables: yield* Effect.fromResult(reads.tables),
    closedDates: getFullyOccupiedCalendarDates(
      yield* Effect.fromResult(reads.limitations)
    ),
    bookings: getBookingsWithCapacityClaims(
      excludeDotyposReservationsById(observations.reservations, expiredIds),
      {
        passDayIntents: observations.passDayIntents,
        localTableClaims,
        teamTableReservationIds: observations.teamTableReservationIds,
      },
      supersededOrderIds
    ),
  };
});

const evaluateUnlimitedCapacity = Effect.fn("evaluateUnlimitedCapacity")(
  function* (
    selection: UnlimitedPassCapacitySelection,
    dates: readonly Temporal.PlainDate[],
    now: Temporal.Instant,
    {
      tables,
      closedDates,
      bookings,
    }: Effect.Success<ReturnType<typeof loadUnlimitedInventory>>
  ) {
    const query = getCapacityQuery(selection);

    const candidates = yield* Effect.fromResult(
      decodeTableCandidates(
        getWorkspaceTableCandidatesByPredicate(tables, (tags) =>
          isWorkspaceCoworkTableCandidate(tags, query)
        )
      )
    );
    const today = getCurrentWorkspaceDate(now);
    const days = dates.map((serviceDate) => {
      const interval = getCoworkReservationInterval(
        query.entryTier,
        serviceDate.toString()
      );
      const occupancy = getTableBookingOccupancyById(
        bookings,
        getOccupancyWindow(interval)
      );
      const date = serviceDate.toString();
      const closed =
        Temporal.PlainDate.compare(serviceDate, today) < 0 ||
        closedDates.has(date) ||
        isCoworkOpenSpaceDayCutoffReached({
          entryTier: query.entryTier,
          date,
          now,
        });
      const freeTables = closed
        ? []
        : candidates
            .filter((candidate) => hasCandidateCapacity([candidate], occupancy))
            .map(({ table }) => table);

      return { serviceDate, interval, occupancy, freeTables };
    });

    return { tables, days };
  }
);

type CapacityInventory = Effect.Success<
  ReturnType<typeof evaluateUnlimitedCapacity>
>;
type CapacityDay = CapacityInventory["days"][number];

const getCommonDesks = (days: readonly CapacityDay[]) => {
  const [firstDay] = days;
  return firstDay === undefined
    ? []
    : firstDay.freeTables.filter(({ id }) =>
        days.every(({ freeTables }) =>
          freeTables.some((table) => table.id === id)
        )
      );
};

type UnlimitedStartRange = {
  readonly startsOn: Temporal.PlainDate;
  readonly endsBefore: Temporal.PlainDate;
  readonly supersededOrderIds?: ReadonlySet<OrderId>;
};

const getStartRangeDates = Effect.fnUntraced(function* (
  input: UnlimitedStartRange
) {
  const dayCount = input.startsOn.until(input.endsBefore).days;
  if (dayCount < 0 || dayCount > unlimitedStartRangeMaxDays) {
    return yield* new InvalidUnlimitedStartRange({
      message: `Unlimited start range must cover at most ${unlimitedStartRangeMaxDays} days in chronological order.`,
    });
  }
  const dates =
    dayCount === 0
      ? []
      : getPlainDatesBetween(
          input.startsOn,
          input.endsBefore.add({ days: unlimitedPassDays - 2 })
        );
  return { dayCount, dates };
});

const filterBookableStarts = (
  selection: UnlimitedPassCapacitySelection,
  dates: readonly Temporal.PlainDate[],
  dayCount: number,
  days: readonly CapacityDay[]
) =>
  dates.slice(0, dayCount).filter((_, index) => {
    const window = days.slice(index, index + unlimitedPassDays);
    return selection.tier === "open-space"
      ? window.every(({ freeTables }) => freeTables.length > 0)
      : getCommonDesks(window).length > 0;
  });

/** Loads a calendar-sized range of possible starts with one inventory read. */
export const getBookableUnlimitedStarts = Effect.fn(
  "getBookableUnlimitedStarts"
)(function* (
  input: UnlimitedStartRange & {
    readonly selection: UnlimitedPassCapacitySelection;
  }
) {
  const { dayCount, dates } = yield* getStartRangeDates(input);
  if (!dayCount || !Arr.isReadonlyArrayNonEmpty(dates)) return [];
  const now = Temporal.Now.instant();
  const inventory = yield* loadUnlimitedInventory(dates, now, input);
  const { days } = yield* evaluateUnlimitedCapacity(
    input.selection,
    dates,
    now,
    inventory
  );
  return filterBookableStarts(input.selection, dates, dayCount, days);
});

/** All offers on a visible calendar share the same provider inventory read. */
export const getBookableUnlimitedStartMatrix = Effect.fn(
  "getBookableUnlimitedStartMatrix"
)(function* (input: UnlimitedStartRange) {
  const { dates, dayCount } = yield* getStartRangeDates(input);
  const now = Temporal.Now.instant();
  const inventory =
    dayCount && Arr.isReadonlyArrayNonEmpty(dates)
      ? yield* loadUnlimitedInventory(dates, now, input)
      : undefined;
  const read = (selection: UnlimitedPassCapacitySelection) =>
    inventory
      ? evaluateUnlimitedCapacity(selection, dates, now, inventory).pipe(
          Effect.map(({ days }) =>
            filterBookableStarts(selection, dates, dayCount, days)
          )
        )
      : Effect.succeed([]);
  const workstation = (monitorOption: WorkspaceProductMonitorOption) =>
    read({ tier: "reserved-desk-workstation", monitorOption });
  const [first, second, third, fourth] = workspaceProductMonitorOptions;
  return yield* Effect.all({
    "open-space": read({ tier: "open-space" }),
    "reserved-desk": read({ tier: "reserved-desk" }),
    "reserved-desk-workstation": Effect.all({
      [first]: workstation(first),
      [second]: workstation(second),
      [third]: workstation(third),
      [fourth]: workstation(fourth),
    }),
  });
});

const getPassDates = (startDate: Temporal.PlainDate) =>
  getPlainDatesBetween(
    startDate,
    startDate.add({ days: unlimitedPassDays - 1 })
  );

const allocateUnlimitedPass = Effect.fn("allocateUnlimitedPass")(function* (
  selection: UnlimitedPassCapacitySelection,
  dates: readonly Temporal.PlainDate[],
  preferredDeskIds: readonly DotyposTableId[] = [],
  ended: Pick<
    NonNullable<Parameters<typeof loadUnlimitedInventory>[2]>,
    "abandonedOrderIds" | "lostReservationIds"
  > = {}
) {
  if (!Arr.isReadonlyArrayNonEmpty(dates)) {
    return yield* new UnlimitedPassCapacityUnavailable({
      blockingDates: dates,
      reason: "day-unavailable",
    });
  }
  const now = Temporal.Now.instant();
  const inventory = yield* loadUnlimitedInventory(dates, now, ended);
  const { tables, days } = yield* evaluateUnlimitedCapacity(
    selection,
    dates,
    now,
    inventory
  );
  const blocked = days.filter(({ freeTables }) => freeTables.length === 0);
  if (blocked.length > 0) {
    return yield* new UnlimitedPassCapacityUnavailable({
      blockingDates: blocked.map(({ serviceDate }) => serviceDate),
      reason: "day-unavailable",
    });
  }

  if (selection.tier === "open-space") {
    const planDays = yield* Effect.forEach(
      days,
      Effect.fnUntraced(function* ({
        serviceDate,
        interval,
        freeTables,
        occupancy,
      }) {
        const table = yield* selectOpenSpaceTableFromCandidates(
          freeTables,
          tables,
          occupancy
        );
        // Capacity was checked above, using the same seats and occupancy.
        if (table === undefined) {
          return yield* new UnlimitedPassCapacityUnavailable({
            blockingDates: [serviceDate],
            reason: "day-unavailable",
          });
        }
        return { serviceDate, interval, tableId: table.id };
      })
    );
    return {
      days: planDays,
      pinnedDesk: null,
    } satisfies UnlimitedPassCapacityPlan;
  }

  const commonDesks = getCommonDesks(days);
  if (commonDesks.length === 0) {
    return yield* new UnlimitedPassCapacityUnavailable({
      blockingDates: dates,
      reason: "no-common-desk",
    });
  }

  const [preferredDesk] = preferredDeskIds.flatMap(
    (preferred) => commonDesks.find(({ id }) => id === preferred) ?? []
  );
  // Fall back to the day-booking ranking when no previous desk covers the period.
  const [firstDay] = days;
  const desk =
    preferredDesk ??
    (firstDay === undefined
      ? undefined
      : yield* selectWorkspaceTableFromCandidates(
          commonDesks,
          tables,
          firstDay.occupancy
        ));
  if (desk === undefined) {
    return yield* new UnlimitedPassCapacityUnavailable({
      blockingDates: dates,
      reason: "no-common-desk",
    });
  }
  return {
    pinnedDesk: { id: desk.id, name: desk.name },
    days: days.map(({ serviceDate, interval }) => ({
      serviceDate,
      interval,
      tableId: desk.id,
    })),
  } satisfies UnlimitedPassCapacityPlan;
});

/** The callback commits the plan's durable day intents before releasing the locks. */
export const withUnlimitedPassCapacity = <A, E, R>(
  input: {
    readonly selection: UnlimitedPassCapacitySelection;
    readonly startDate: Temporal.PlainDate;
    /** The pass's previous desks, best first. */
    readonly preferredDeskIds?: readonly DotyposTableId[];
    /**
     * Unpaid orders this member's new one takes over from. A booking they
     * asked for keeps no seat unless Dotypos shows it: one that still arrives
     * is the same member's, and is cancelled with its order.
     */
    readonly abandonedOrderIds?: ReadonlySet<OrderId>;
  },
  save: (plan: UnlimitedPassCapacityPlan) => Effect.Effect<A, E, R>
) => {
  return withUnlimitedPassCapacityForDates(
    {
      selection: input.selection,
      dates: getPassDates(input.startDate),
      preferredDeskIds: input.preferredDeskIds,
      abandonedOrderIds: input.abandonedOrderIds,
    },
    save
  );
};

/** Reserves all dates in the change using the same locks as ordinary booking. */
export const withUnlimitedPassCapacityForDates = <A, E, R>(
  {
    selection,
    dates,
    preferredDeskIds,
    abandonedOrderIds,
    lostReservationIds,
  }: {
    readonly selection: UnlimitedPassCapacitySelection;
    readonly dates: readonly Temporal.PlainDate[];
    readonly preferredDeskIds?: readonly DotyposTableId[];
    readonly abandonedOrderIds?: ReadonlySet<OrderId>;
    /** Bookings of days `save` ends, which keep no seat of their own. */
    readonly lostReservationIds?: ReadonlySet<DotyposReservationId>;
  },
  save: (plan: UnlimitedPassCapacityPlan) => Effect.Effect<A, E, R>
) =>
  allocateUnlimitedPass(selection, dates, preferredDeskIds, {
    abandonedOrderIds,
    lostReservationIds,
  }).pipe(
    Effect.flatMap(save),
    WorkspaceLockSections.reservationCapacity(dates)
  );
