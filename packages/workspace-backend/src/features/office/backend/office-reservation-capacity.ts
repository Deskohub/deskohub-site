import type { DotyposTable } from "@deskohub/dotypos";
import {
  getWorkspaceTableCandidates,
  getWorkspaceTableSeatCapacity,
  workspaceOfficeReservationTableTag,
} from "@deskohub/workspace-backend/features/checkout/backend/reservation/workspace-table-selection";
import { Data, Effect } from "effect";

/** Workspace's Dotypos tables don't hold exactly one assignable office table. */
class OfficeTableUnconfigured extends Data.TaggedError(
  "OfficeTableUnconfigured"
)<{ readonly message: string }> {}

export const getOfficeReservationSeatCapacity = Effect.fn(function* (
  tables: readonly DotyposTable[]
) {
  const candidates = getWorkspaceTableCandidates(tables, [
    workspaceOfficeReservationTableTag,
  ]);
  const [candidate, ...otherCandidates] = candidates;
  if (candidate === undefined || otherCandidates.length > 0) {
    return yield* new OfficeTableUnconfigured({
      message:
        "Office reservations require exactly one assignable office table.",
    });
  }

  return yield* getWorkspaceTableSeatCapacity(candidate);
});
