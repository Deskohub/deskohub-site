import "server-only";

import {
  type FaqOccupancyStats,
  readFaqOccupancyStats,
} from "@deskohub/workspace-backend/features/faq/backend/faq-occupancy";
import { Duration, Effect, Option } from "effect";
import "@/shared/polyfills/temporal";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { readSharedSnapshot } from "@/shared/backend/shared-snapshot";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { currentPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import { remoteReservationReads } from "@/shared/rpc/reservation-reads-backend";
import { ReservationReadsBackendLive } from "@/shared/rpc/reservation-reads-transport.server";

/** Reads the stats through Workspace API, or from Dotypos in this process. */
const loadFaqOccupancy = Effect.gen(function* () {
  const remote = yield* remoteReservationReads;
  if (Option.isSome(remote)) return yield* remote.value.faqOccupancy;
  return yield* readFaqOccupancyStats().pipe(
    Effect.provide(WorkspaceDotyposLayer)
  );
}).pipe(Effect.provide(ReservationReadsBackendLive));

/**
 * How long the occupancy load may run before the FAQ falls back to unknown
 * stats: well under Next's 50-second "use cache" prerender abort, since a
 * month of reservations pages through Dotypos with only a per-page timeout.
 */
const occupancyLoadDeadline = Duration.seconds(15);

/**
 * The life of the stats a Dotypos outage left unknown: refreshed within a
 * minute, with the expiry at the 5-minute prerender threshold so the FAQ
 * page stays in the static shell.
 */
const unknownOccupancyLife = { stale: 30, revalidate: 60, expire: 300 };

const lastMonth = loadFaqOccupancy.pipe(
  Effect.map(
    (stats): FaqOccupancyStats => ({
      averageReservationsPerDay: stats.averageReservationsPerDay,
      coworkSeatCapacity: stats.coworkSeatCapacity,
    })
  ),
  Effect.timeout(occupancyLoadDeadline)
);

export function loadFaqOccupancyStats(): Promise<
  FaqOccupancyStats | undefined
> {
  if (currentPreviewFrontendRequest() === undefined) return cachedOccupancy();
  return lastMonth.pipe(
    runWorkspaceEffectOrElse("faq.occupancy.load", {
      boundary: "page",
      failureCode: "faq.occupancy.load_failed",
      orElse: () => undefined,
    })
  );
}

/**
 * The life of loaded stats. They cover last month, so they change little
 * before the next one starts, and each load reads that whole month from
 * Dotypos, whose request allowance live bookings share.
 */
const lastMonthOccupancyLife = {
  stale: 30,
  revalidate: 60 * 60 * 6,
  expire: 60 * 60 * 24,
};

/**
 * Last month's occupancy, or undefined when Dotypos or the Workspace runtime
 * can't provide it: under Cache Components a throwing "use cache" function
 * fails the prerender even when the caller catches it.
 */
async function cachedOccupancy(): Promise<FaqOccupancyStats | undefined> {
  "use cache: remote";

  return await readSharedSnapshot("faq.occupancy.load", lastMonth, {
    boundary: "page",
    complete: { lifetime: lastMonthOccupancyLife },
    failure: {
      failureCode: "faq.occupancy.load_failed",
      fallback: () => undefined,
      lifetime: unknownOccupancyLife,
    },
  });
}
