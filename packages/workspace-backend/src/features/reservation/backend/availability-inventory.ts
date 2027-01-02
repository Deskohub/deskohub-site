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
import {
  Cache,
  Clock,
  Context,
  Data,
  Duration,
  Effect,
  Layer,
  Option,
} from "effect";
import {
  CalendarResourceConfig,
  type WorkspaceLimitationsCalendarId,
} from "../../../shared/calendar-resource-config";
import { currentReservationRevision } from "../../../shared/reservation-revision";
import { shareAcrossRequests } from "../../../shared/share-across-requests";
import type { SharedSnapshotLoadFailure } from "../../../shared/snapshot-load-failure";
import {
  GoogleCalendarWorkspaceLimitationsService,
  type WorkspaceCalendarLimitation,
} from "./google-calendar-workspace-limitations.service";
import {
  type ReservationRecord,
  toReservationRecord,
} from "./reservation-record";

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

/** A provider read, and the moment it stops counting as recent. */
interface Snapshot<A> {
  readonly value: A;
  readonly expiresAt: number;
}

/**
 * Successful provider reads shared across requests. A request never receives
 * a read that started `timeToLive` or longer before the request did, however
 * slow the provider was. Concurrent requests for one key share a lookup. A
 * failed read, or one whose last waiter cancels, is never kept.
 */
const makeReadSnapshots = <Key, A, E, R>({
  timeToLive,
  read,
}: {
  readonly timeToLive: Duration.Input;
  readonly read: (key: Key) => Effect.Effect<A, E, R>;
}) =>
  Effect.gen(function* () {
    const load = Effect.fnUntraced(function* (key: Key) {
      const startedAt = yield* Clock.currentTimeMillis;
      const value = yield* read(key);
      return {
        value,
        expiresAt: startedAt + Duration.toMillis(timeToLive),
      } satisfies Snapshot<A>;
    });
    const completed = yield* Cache.make({
      capacity: 128,
      requireServicesAt: "lookup",
      // Only bounds memory. `expiresAt` decides whether a read is recent.
      timeToLive,
      lookup: load,
    });

    // Effect's capacity limit can evict a pending lookup. Share active reads
    // separately and remove each one as soon as it settles or loses its last waiter.
    const recent = yield* Cache.make({
      capacity: Number.POSITIVE_INFINITY,
      requireServicesAt: "lookup",
      timeToLive: 0,
      lookup: Effect.fnUntraced(function* (key: Key) {
        const snapshot = yield* Cache.getSuccess(completed, key);
        const now = yield* Clock.currentTimeMillis;
        if (Option.isSome(snapshot) && now < snapshot.value.expiresAt)
          return snapshot.value;
        const loaded = yield* load(key);
        yield* Cache.set(completed, key, loaded);
        return loaded;
      }),
    });

    return {
      get: Effect.fnUntraced(function* (key: Key) {
        const requestedAt = yield* Clock.currentTimeMillis;
        // A request can join a lookup that was already too old. Read again then.
        const snapshot = yield* Cache.get(recent, key).pipe(
          Effect.repeat({ until: ({ expiresAt }) => requestedAt < expiresAt })
        );
        return snapshot.value;
      }),
    };
  }).pipe(
    // Cache captures its construction context. Keep the first request out of
    // the process cache and supply the current providers only on a lookup.
    Effect.updateContext((_: Context.Context<never>) => Context.empty())
  );

/** The venue whose providers a snapshot was read from. */
interface SnapshotVenue {
  readonly calendarId: WorkspaceLimitationsCalendarId;
}

class LimitationRange extends Data.Class<
  GoogleCalendarEventQuery & SnapshotVenue
> {}

class VenueTables extends Data.Class<SnapshotVenue> {}

class OccupancyInterval extends Data.Class<
  SnapshotVenue & {
    readonly startsAt: string;
    readonly endsAt: string;
    /** Separates reads from before and after a write in this process. */
    readonly reservationRevision: number;
  }
> {}

const makeBrowsingSnapshots = Effect.all({
  limitations: makeReadSnapshots({
    timeToLive: "30 seconds",
    read: ({ from, to }: LimitationRange) =>
      Effect.flatMap(GoogleCalendarWorkspaceLimitationsService, (calendar) =>
        calendar.listLimitations({ from, to })
      ),
  }),
  // Staff rarely change tables.
  tables: makeReadSnapshots({
    timeToLive: "5 minutes",
    read: (_: VenueTables) =>
      Effect.flatMap(DotyposService, (dotypos) => dotypos.getTables()),
  }),
  reservations: makeReadSnapshots({
    timeToLive: "30 seconds",
    read: ({ startsAt, endsAt }: OccupancyInterval) =>
      Effect.flatMap(DotyposService, (dotypos) =>
        dotypos.listActiveReservationsOverlapping({
          startDate: new Date(startsAt),
          endDate: new Date(endsAt),
        })
      ).pipe(Effect.map((records) => records.map(toReservationRecord))),
  }),
});

class BrowsingSnapshots extends Context.Service<
  BrowsingSnapshots,
  Effect.Success<typeof makeBrowsingSnapshots>
>()("@deskohub-workspace/reservation/BrowsingSnapshots") {
  static Default = shareAcrossRequests(
    Layer.effect(this, makeBrowsingSnapshots)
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

  /**
   * API browsing shares recent provider reads. A reservation written by this
   * process shows at once; one written elsewhere, within 30 seconds.
   */
  static Browsing = Layer.effect(
    this,
    Effect.gen(function* () {
      const dotypos = yield* DotyposService;
      const calendar = yield* GoogleCalendarWorkspaceLimitationsService;
      const { workspaceLimitationsCalendarId: calendarId } =
        yield* CalendarResourceConfig;
      const snapshots = yield* BrowsingSnapshots;
      return {
        tables: snapshots.tables
          .get(new VenueTables({ calendarId }))
          .pipe(Effect.provideService(DotyposService, dotypos)),
        listActiveReservationsOverlapping: ({ startDate, endDate }) =>
          Effect.suspend(() =>
            snapshots.reservations.get(
              new OccupancyInterval({
                calendarId,
                startsAt: startDate.toISOString(),
                endsAt: endDate.toISOString(),
                reservationRevision: currentReservationRevision(),
              })
            )
          ).pipe(Effect.provideService(DotyposService, dotypos)),
        listLimitations: ({ from, to }) =>
          snapshots.limitations
            .get(new LimitationRange({ calendarId, from, to }))
            .pipe(
              Effect.provideService(
                GoogleCalendarWorkspaceLimitationsService,
                calendar
              )
            ),
      } satisfies AvailabilityInventory;
    })
  ).pipe(Layer.provide(BrowsingSnapshots.Default));
}
