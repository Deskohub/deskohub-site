import "server-only";

import { Effect } from "effect";
import { pagePreloadDeadline } from "@/features/reservation/backend/page-preload";
import { WorkspaceDotyposLayer } from "@/shared/backend/config/dotypos.config";
import { runWorkspaceEffectOrElse } from "@/shared/backend/workspace-effect";
import { loadTeamTableSeatCapacities } from "./team-table-capacity.server";

/**
 * Loads Team Table seat capacities for a reservation page, resolving to
 * `null` when the inventory is unavailable or misses the page deadline.
 */
export const preloadTeamTableSeatCapacities = (operation: string) =>
  loadTeamTableSeatCapacities().pipe(
    Effect.provide(WorkspaceDotyposLayer),
    Effect.timeout(pagePreloadDeadline),
    runWorkspaceEffectOrElse(operation, {
      boundary: "page",
      failureCode: "team_table_inventory_unavailable",
      orElse: () => null,
    })
  );
