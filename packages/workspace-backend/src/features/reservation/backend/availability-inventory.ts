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
import { Cache, Context, Data, Effect, Exit, Layer } from "effect";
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

class ClosureRange extends Data.Class<
  GoogleCalendarEventQuery & {
    readonly calendarId: WorkspaceLimitationsCalendarId;
  }
> {}

const makeClosureSnapshots = Cache.makeWith(
  ({ from, to }: ClosureRange) =>
    Effect.flatMap(GoogleCalendarWorkspaceLimitationsService, (calendar) =>
      calendar.listLimitations({ from, to })
    ),
  {
    capacity: 128,
    requireServicesAt: "lookup",
    timeToLive: (exit) => (Exit.isSuccess(exit) ? "30 seconds" : 0),
  }
).pipe(
  // Cache captures its construction context. Keep the first request out of
  // the process cache and supply the current calendar only on a lookup.
  Effect.updateContext((_: Context.Context<never>) => Context.empty())
);

class ClosureSnapshots extends Context.Service<
  ClosureSnapshots,
  Effect.Success<typeof makeClosureSnapshots>
>()("@deskohub-workspace/reservation/ClosureSnapshots") {
  static Default = shareAcrossRequests(
    Layer.effect(this, makeClosureSnapshots)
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

  /** API browsing shares only successful closure reads, never occupancy. */
  static Browsing = Layer.effect(
    this,
    Effect.gen(function* () {
      const inventory = yield* makeProviderInventory;
      const calendar = yield* GoogleCalendarWorkspaceLimitationsService;
      const { workspaceLimitationsCalendarId: calendarId } =
        yield* CalendarResourceConfig;
      const snapshots = yield* ClosureSnapshots;
      return {
        ...inventory,
        listLimitations: ({ from, to }) =>
          Cache.get(snapshots, new ClosureRange({ calendarId, from, to })).pipe(
            Effect.provideService(
              GoogleCalendarWorkspaceLimitationsService,
              calendar
            )
          ),
      } satisfies AvailabilityInventory;
    })
  ).pipe(Layer.provide(ClosureSnapshots.Default));
}
