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
import { remoteReservationReads } from "@/shared/rpc/reservation-reads-backend";
import { ReservationReadsBackendLive } from "@/shared/rpc/reservation-reads-transport.server";
import { availabilityTags } from "@/shared/utils/cache-tags";
import { AdvisoryAvailabilityInventory } from "./availability-inventory";

/**
 * Serves advisory availability from cross-request snapshots. Each snapshot is
 * fresh for its profile's `revalidate` window, then served stale while it
 * refreshes until `expire`. Failed loads are never cached.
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

export async function loadSharedTables(): Promise<readonly DotyposTable[]> {
  "use cache: remote";

  return await readSharedSnapshot(
    "reservation.availability.tables.load",
    Effect.gen(function* () {
      const remote = yield* remoteReservationReads;
      if (Option.isSome(remote)) return yield* remote.value.tables;
      return yield* Effect.flatMap(DotyposService, (dotypos) =>
        dotypos.getTables()
      ).pipe(Effect.provide(WorkspaceDotyposLayer));
    }).pipe(Effect.provide(ReservationReadsBackendLive)),
    {
      complete: {
        lifetime: "availabilityTables",
        tags: [availabilityTags.tables],
      },
    }
  );
}

/**
 * Keyed by the Prague-midnight bounds of the requested date range, and keeps
 * only the fields occupancy reads so customer links and notes are not shared.
 */
export async function loadSharedActiveReservations(interval: {
  readonly startsAt: string;
  readonly endsAt: string;
}): Promise<readonly ReservationRecord[]> {
  "use cache: remote";

  return await readSharedSnapshot(
    "reservation.availability.reservations.load",
    Effect.gen(function* () {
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
    }).pipe(Effect.provide(ReservationReadsBackendLive)),
    {
      complete: {
        lifetime: "availabilityReservations",
        tags: [availabilityTags.reservations],
      },
    }
  );
}

export async function loadSharedLimitations(
  query: GoogleCalendarEventQuery
): Promise<readonly WorkspaceCalendarLimitation[]> {
  "use cache: remote";

  return await readSharedSnapshot(
    "reservation.availability.limitations.load",
    Effect.gen(function* () {
      const remote = yield* remoteReservationReads;
      if (Option.isSome(remote)) {
        return yield* remote.value.calendarLimitations(query);
      }
      return yield* Effect.flatMap(
        GoogleCalendarWorkspaceLimitationsService,
        (calendar) => calendar.listLimitations(query)
      ).pipe(Effect.provide(GoogleCalendarWorkspaceLimitationsService.Live));
    }).pipe(Effect.provide(ReservationReadsBackendLive)),
    {
      complete: {
        lifetime: "availabilityCalendar",
        tags: [availabilityTags.calendar],
      },
    }
  );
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
