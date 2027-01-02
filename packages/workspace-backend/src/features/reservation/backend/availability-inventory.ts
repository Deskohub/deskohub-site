import {
  type DotyposReadFailure,
  type DotyposReservationInterval,
  DotyposService,
  type DotyposTable,
} from "@deskohub/dotypos";
import type {
  GoogleCalendarError,
  GoogleCalendarEventQuery,
} from "@deskohub/google-calendar";
import { Cache, Context, Data, Effect, Layer, Option } from "effect";
import {
  CalendarResourceConfig,
  type WorkspaceLimitationsCalendarId,
} from "../../../shared/calendar-resource-config";
import { shareAcrossRequests } from "../../../shared/share-across-requests";
import type { SharedSnapshotLoadFailure } from "../../../shared/snapshot-load-failure";
import {
  GoogleCalendarWorkspaceLimitationsService,
  type WorkspaceCalendarLimitation,
} from "./google-calendar-workspace-limitations.service";
import type { ReservationRecord } from "./reservation-record";

export type AvailabilityInventoryError =
  | DotyposReadFailure
  | GoogleCalendarError
  | SharedSnapshotLoadFailure;

export const getFullyOccupiedCalendarDates = (
  limitations: readonly WorkspaceCalendarLimitation[]
) =>
  new Set(
    limitations.flatMap((limitation) =>
      limitation._tag === "FullyOccupied" ? [limitation.date] : []
    )
  );

/** The provider reads that availability is computed from. */
export interface AvailabilityInventory {
  readonly tables: Effect.Effect<
    readonly DotyposTable[],
    AvailabilityInventoryError
  >;
  readonly listActiveReservationsOverlapping: (
    interval: DotyposReservationInterval
  ) => Effect.Effect<readonly ReservationRecord[], AvailabilityInventoryError>;
  readonly listLimitations: (
    query: GoogleCalendarEventQuery
  ) => Effect.Effect<
    readonly WorkspaceCalendarLimitation[],
    AvailabilityInventoryError
  >;
}

/** Reads every availability input live from its provider. */
export const makeProviderInventory = Effect.gen(function* () {
  const dotypos = yield* DotyposService;
  const calendarLimitations = yield* GoogleCalendarWorkspaceLimitationsService;

  return {
    tables: dotypos.getTables(),
    listActiveReservationsOverlapping: (interval) =>
      dotypos.listActiveReservationsOverlapping(interval),
    listLimitations: (query) => calendarLimitations.listLimitations(query),
  } satisfies AvailabilityInventory;
});

class LimitationRange extends Data.Class<
  GoogleCalendarEventQuery & {
    readonly calendarId: WorkspaceLimitationsCalendarId;
  }
> {}

const makeLimitationSnapshots = Effect.gen(function* () {
  const completed = yield* Cache.make({
    capacity: 128,
    requireServicesAt: "lookup",
    timeToLive: "30 seconds",
    lookup: ({ from, to }: LimitationRange) =>
      Effect.flatMap(GoogleCalendarWorkspaceLimitationsService, (calendar) =>
        calendar.listLimitations({ from, to })
      ),
  });

  // Effect's capacity limit can evict a pending lookup. Share active reads
  // separately and remove each one as soon as it settles or loses its last waiter.
  return yield* Cache.make({
    capacity: Number.POSITIVE_INFINITY,
    requireServicesAt: "lookup",
    timeToLive: 0,
    lookup: Effect.fnUntraced(function* (range: LimitationRange) {
      const snapshot = yield* Cache.getSuccess(completed, range);
      if (Option.isSome(snapshot)) return snapshot.value;
      const limitations = yield* completed.lookup(range);
      yield* Cache.set(completed, range, limitations);
      return limitations;
    }),
  });
}).pipe(
  // Cache captures its construction context. Keep the first request out of
  // the process cache and supply the current calendar only on a lookup.
  Effect.updateContext((_: Context.Context<never>) => Context.empty())
);

class LimitationSnapshots extends Context.Service<
  LimitationSnapshots,
  Effect.Success<typeof makeLimitationSnapshots>
>()("@deskohub-workspace/reservation/LimitationSnapshots") {
  static Default = shareAcrossRequests(
    Layer.effect(this, makeLimitationSnapshots)
  );
}

/**
 * The inventory behind advisory availability reads, which may serve a shared
 * snapshot. Checks that guard a booking read the providers directly instead.
 */
export class AdvisoryAvailabilityInventory extends Context.Service<
  AdvisoryAvailabilityInventory,
  AvailabilityInventory
>()("@deskohub-workspace/reservation/AdvisoryAvailabilityInventory") {
  static Provider = Layer.effect(this, makeProviderInventory);

  /** API browsing shares Calendar limitations. Reservation and table reads stay live. */
  static Browsing = Layer.effect(
    this,
    Effect.gen(function* () {
      const inventory = yield* makeProviderInventory;
      const calendar = yield* GoogleCalendarWorkspaceLimitationsService;
      const { workspaceLimitationsCalendarId: calendarId } =
        yield* CalendarResourceConfig;
      const snapshots = yield* LimitationSnapshots;
      return {
        ...inventory,
        listLimitations: ({ from, to }) =>
          Cache.get(
            snapshots,
            new LimitationRange({ calendarId, from, to })
          ).pipe(
            Effect.provideService(
              GoogleCalendarWorkspaceLimitationsService,
              calendar
            )
          ),
      } satisfies AvailabilityInventory;
    })
  ).pipe(Layer.provide(LimitationSnapshots.Default));
}
