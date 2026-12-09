import { DotyposService, type DotyposTable } from "@deskohub/dotypos";
import { Data, Effect } from "effect";
import {
  getWorkspaceTableCandidates,
  getWorkspaceTableSeatCapacity,
  workspaceOfficeReservationTableTag,
} from "../../checkout/backend/reservation/workspace-table-selection";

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

/** Reads Dotypos tables and returns the office reservation's seat capacity. */
export const readOfficeReservationSeatCapacity = Effect.fn(
  "OfficeReservationSeatCapacity.read"
)(function* () {
  const dotypos = yield* DotyposService;
  return yield* getOfficeReservationSeatCapacity(yield* dotypos.getTables());
});
