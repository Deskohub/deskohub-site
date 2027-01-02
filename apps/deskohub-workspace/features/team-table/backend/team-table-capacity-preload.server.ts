import "server-only";

import { Effect, Option } from "effect";
import { pagePreloadDeadline } from "@/features/reservation/backend/page-preload";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { remoteReservationReads } from "@/shared/rpc/reservation-reads-backend";
import { ReservationReadsBackendLive } from "@/shared/rpc/reservation-reads-transport.server";
import {
  getTeamTableSeatCapacities,
  loadTeamTableSeatCapacities,
} from "./team-table-capacity";

/**
 * Reads Team Table seat capacities through Workspace API, or directly from
 * Dotypos in this process when reservation reads run locally.
 */
const readTeamTableSeatCapacities = Effect.gen(function* () {
  const remote = yield* remoteReservationReads;
  if (Option.isSome(remote)) {
    return yield* getTeamTableSeatCapacities(yield* remote.value.tables);
  }
  return yield* loadTeamTableSeatCapacities().pipe(
    Effect.provide(WorkspaceDotyposLayer)
  );
}).pipe(Effect.provide(ReservationReadsBackendLive));

/**
 * Loads Team Table seat capacities for a reservation page, resolving to
 * `null` when the inventory is unavailable or misses the page deadline.
 */
export const preloadTeamTableSeatCapacities = (operation: string) =>
  readTeamTableSeatCapacities.pipe(
    Effect.timeout(pagePreloadDeadline),
    runWorkspaceEffectOrElse(operation, {
      boundary: "page",
      failureCode: "team_table_inventory_unavailable",
      orElse: () => null,
    })
  );
