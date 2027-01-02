import "server-only";

import { DotyposService, type DotyposTable } from "@deskohub/dotypos";
import type { GoogleCalendarEventQuery } from "@deskohub/google-calendar";
import {
  GoogleCalendarWorkspaceLimitationsService,
  type WorkspaceCalendarLimitation,
} from "@deskohub/workspace-backend/features/reservation/backend/google-calendar-workspace-limitations.service";
import {
  type ReservationRecord,
  toReservationRecord,
} from "@deskohub/workspace-backend/features/reservation/backend/reservation-record";
import { Effect, Layer, Option } from "effect";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import {
  fromSharedSnapshot,
  readSharedSnapshot,
} from "@/shared/backend/shared-snapshot";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { remoteReservationReads } from "@/shared/rpc/reservation-reads-backend";
import { ReservationReadsBackendLive } from "@/shared/rpc/reservation-reads-transport.server";
import { availabilityTags } from "@/shared/utils/cache-tags";
import { AdvisoryAvailabilityInventory } from "./availability-inventory";

/**
 * Serves advisory availability from cross-request snapshots. Each snapshot is
 * fresh for its profile's `revalidate` window, then served stale while it
 * refreshes until `expire`. Failed loads are never cached.
 *
 * Installed PR previews bypass the remote cache outside the `"use cache"`
 * boundary so paired deployments never share cached snapshots across origins,
 * read a warmed ordinary host entry, or reuse answers after revocation.
 *
 * The loaders are only referenced inside callbacks: the `"use cache"` compiler
 * turns them into bindings assigned after this layer is evaluated.
 */
export const SharedAvailabilityInventoryLive = Layer.succeed(
  AdvisoryAvailabilityInventory,
  {
    tables: fromAvailabilitySnapshot("getTables", () => loadSharedTables()),
    listActiveReservationsOverlapping: ({ startDate, endDate }) =>
      fromAvailabilitySnapshot("listActiveReservationsOverlapping", () =>
        loadSharedActiveReservations({
          startsAt: startDate.toISOString(),
          endsAt: endDate.toISOString(),
        })
      ),
    listLimitations: ({ from, to }) =>
      fromAvailabilitySnapshot("listLimitations", () =>
        loadSharedLimitations({ from, to })
      ),
  }
);

const readTables = Effect.gen(function* () {
  const remote = yield* remoteReservationReads;
  if (Option.isSome(remote)) return yield* remote.value.tables;
  return yield* Effect.flatMap(DotyposService, (dotypos) =>
    dotypos.getTables()
  ).pipe(Effect.provide(WorkspaceDotyposLayer));
}).pipe(Effect.provide(ReservationReadsBackendLive));

const readActiveReservations = Effect.fnUntraced(
  function* (interval: { readonly startsAt: string; readonly endsAt: string }) {
    const remote = yield* remoteReservationReads;
    if (Option.isSome(remote)) {
      return yield* remote.value.activeReservations(interval);
    }
    return yield* Effect.flatMap(DotyposService, (dotypos) =>
      dotypos.listActiveReservationsOverlapping({
        startDate: new Date(interval.startsAt),
        endDate: new Date(interval.endsAt),
      })
    ).pipe(
      Effect.map((reservations) => reservations.map(toReservationRecord)),
      Effect.provide(WorkspaceDotyposLayer)
    );
  },
  (effect) => effect.pipe(Effect.provide(ReservationReadsBackendLive))
);

const readLimitations = Effect.fnUntraced(
  function* (query: GoogleCalendarEventQuery) {
    const remote = yield* remoteReservationReads;
    if (Option.isSome(remote)) {
      return yield* remote.value.calendarLimitations(query);
    }
    return yield* Effect.flatMap(
      GoogleCalendarWorkspaceLimitationsService,
      (calendar) => calendar.listLimitations(query)
    ).pipe(Effect.provide(GoogleCalendarWorkspaceLimitationsService.Live));
  },
  (effect) => effect.pipe(Effect.provide(ReservationReadsBackendLive))
);

async function loadCachedTables(): Promise<readonly DotyposTable[]> {
  "use cache: remote";

  return await readSharedSnapshot(
    "reservation.availability.tables.load",
    readTables,
    {
      complete: {
        lifetime: "availabilityTables",
        tags: [availabilityTags.tables],
      },
    }
  );
}

async function loadCachedActiveReservations(interval: {
  readonly startsAt: string;
  readonly endsAt: string;
}): Promise<readonly ReservationRecord[]> {
  "use cache: remote";

  return await readSharedSnapshot(
    "reservation.availability.reservations.load",
    readActiveReservations(interval),
    {
      complete: {
        lifetime: "availabilityReservations",
        tags: [availabilityTags.reservations],
      },
    }
  );
}

async function loadCachedLimitations(
  query: GoogleCalendarEventQuery
): Promise<readonly WorkspaceCalendarLimitation[]> {
  "use cache: remote";

  return await readSharedSnapshot(
    "reservation.availability.limitations.load",
    readLimitations(query),
    {
      complete: {
        lifetime: "availabilityCalendar",
        tags: [availabilityTags.calendar],
      },
    }
  );
}

export function loadSharedTables(): Promise<readonly DotyposTable[]> {
  if (currentPreviewFrontendRequest() !== undefined) {
    return runWorkspaceEffect("reservation.availability.tables.load")(
      readTables
    );
  }
  return loadCachedTables();
}

/**
 * Keyed by the Prague-midnight bounds of the requested date range, and keeps
 * only the fields occupancy reads so customer links and notes are not shared.
 */
export function loadSharedActiveReservations(interval: {
  readonly startsAt: string;
  readonly endsAt: string;
}): Promise<readonly ReservationRecord[]> {
  if (currentPreviewFrontendRequest() !== undefined) {
    return runWorkspaceEffect("reservation.availability.reservations.load")(
      readActiveReservations(interval)
    );
  }
  return loadCachedActiveReservations(interval);
}

export function loadSharedLimitations(
  query: GoogleCalendarEventQuery
): Promise<readonly WorkspaceCalendarLimitation[]> {
  if (currentPreviewFrontendRequest() !== undefined) {
    return runWorkspaceEffect("reservation.availability.limitations.load")(
      readLimitations(query)
    );
  }
  return loadCachedLimitations(query);
}

function fromAvailabilitySnapshot<A>(
  operation: string,
  load: () => Promise<A>
) {
  return fromSharedSnapshot({
    service: "availability-inventory",
    operation,
    load,
  });
}
