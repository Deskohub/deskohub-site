import type { DotyposTable, DotyposTableId } from "@deskohub/dotypos";
import type { ReservationInterval } from "@deskohub/workspace-domain/features/reservation/reservation-interval";
import { Effect } from "effect";
import type { ReservationRecord } from "../../../reservation/backend/reservation-record";
import {
  getOccupancyWindow,
  getTableBookingOccupancyById,
  toTableBookings,
  workspaceBookingSeatCount,
} from "./workspace-table-occupancy";
import {
  decodeTableCandidates,
  getWorkspaceTableCandidates,
  hasCandidateCapacity,
} from "./workspace-table-selection";

export const getWorkspaceTableOccupancyById = (
  reservations: readonly ReservationRecord[],
  input: ReservationInterval | Temporal.PlainDate
) =>
  getTableBookingOccupancyById(
    toTableBookings(reservations),
    getOccupancyWindow(input)
  );

export const hasAvailableWorkspaceTableCandidate = (
  tables: readonly DotyposTable[],
  requiredTags: readonly string[],
  occupancyByTableId: ReadonlyMap<DotyposTableId, number>,
  seats = workspaceBookingSeatCount,
  requireEmpty = false
) =>
  Effect.fromResult(
    decodeTableCandidates(getWorkspaceTableCandidates(tables, requiredTags))
  ).pipe(
    Effect.map((candidates) =>
      hasCandidateCapacity(candidates, occupancyByTableId, seats, requireEmpty)
    )
  );
