import type {
  DotyposReservation,
  DotyposTable,
  DotyposTableId,
} from "@deskohub/dotypos";
import type { StoredWorkspaceReservationDetails } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { formatNamesWithNumericRanges } from "@deskohub/workspace-domain/shared/utils/number";
import { Result } from "effect";
import {
  decodeTableSeatCapacity,
  getWorkspaceTableCandidatesByPredicate,
  isWorkspaceCoworkTableCandidate,
} from "../../checkout/backend/reservation/workspace-table-selection";
import {
  getWorkspaceTableMap,
  type WorkspaceTableMap,
} from "../../checkout/workspace-table-map";
import { getAssignedTableName } from "./assigned-table-name";

/**
 * The table a customer is told to use: the table assigned to them, or the
 * shared tables an Open Space seat may take.
 */
type CustomerReservationTable = {
  readonly mode: "assigned" | "shared";
  readonly name: string;
};

/** Where a reservation sits, as its customer sees it. */
export type CustomerReservationPlacement = {
  readonly table?: CustomerReservationTable;
  /** The assigned table's room, shown only once the seating map is released. */
  readonly tableMap?: WorkspaceTableMap;
};

export const hasSharedSeating = (details: StoredWorkspaceReservationDetails) =>
  details.kind === "cowork" && details.entryTier === "open-space";

/** Named, assignable Open Space tables whose seat capacity is usable. */
const getOpenSpaceTableNames = (
  tables: readonly DotyposTable[],
  excludedTableIds: ReadonlySet<DotyposTableId>
) =>
  getWorkspaceTableCandidatesByPredicate(tables, (tableTags) =>
    isWorkspaceCoworkTableCandidate(tableTags, { entryTier: "open-space" })
  )
    .filter(
      (table) =>
        !excludedTableIds.has(table.id) &&
        Result.isSuccess(decodeTableSeatCapacity(table))
    )
    .map((table) => table.name?.trim());

type PlacementInput = {
  readonly reservationDetails: StoredWorkspaceReservationDetails;
  readonly dotyposReservation: Pick<DotyposReservation, "_tableId">;
  readonly tables: readonly DotyposTable[];
  /** Absent when the Open Space overlap check is unavailable. */
  readonly openSpaceExcludedTableIds?: ReadonlySet<DotyposTableId>;
  readonly seatingMap: boolean;
};

const getCustomerReservationTable = (
  input: PlacementInput
): CustomerReservationTable | undefined => {
  if (hasSharedSeating(input.reservationDetails)) {
    if (!input.openSpaceExcludedTableIds) return undefined;
    const name = formatNamesWithNumericRanges(
      getOpenSpaceTableNames(input.tables, input.openSpaceExcludedTableIds)
    );
    return name ? { mode: "shared", name } : undefined;
  }

  const name = getAssignedTableName(input.dotyposReservation, input.tables);
  return name ? { mode: "assigned", name } : undefined;
};

/**
 * The customer-facing placement of a booked reservation: the table its
 * customer uses and, when `seatingMap` is released, the assigned table's room.
 */
export const getCustomerReservationPlacement = (
  input: PlacementInput
): CustomerReservationPlacement => {
  const table = getCustomerReservationTable(input);
  const tableMap = input.seatingMap
    ? getWorkspaceTableMap(input.dotyposReservation, input.tables)
    : undefined;

  return {
    ...(table && { table }),
    ...(tableMap && { tableMap }),
  };
};
