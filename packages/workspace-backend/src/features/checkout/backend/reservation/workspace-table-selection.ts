import type { DotyposTable, DotyposTableId } from "@deskohub/dotypos";
import {
  type WorkspaceCoworkProductTier,
  type WorkspaceProductMonitorOption,
  workspaceCoworkHistoricalTiers,
  workspaceProductMonitorOptionTableTags,
} from "@deskohub/workspace-domain/features/checkout/product-catalog";
import {
  type WorkspaceReservationKind,
  workspaceReservationKindSchema,
} from "@deskohub/workspace-domain/features/reservation/reservation-kind";
import {
  BigDecimal,
  Data,
  Effect,
  Match,
  Option,
  Result,
  Schema,
  SchemaTransformation,
} from "effect";
import { workspaceBookingSeatCount } from "./workspace-table-occupancy";

export const workspaceMeetingRoomReservationTableTag =
  "reservation:meeting-room";
export const workspaceOfficeReservationTableTag = "reservation:office";
export const workspaceTableReservationTableTag = "reservation:table";
export const workspaceCoworkOpenSpaceTableTag = "cowork:open-space";
export const workspaceCoworkReservedDeskTableTag = "cowork:reserved-desk";

export type WorkspaceCoworkTableCandidateQuery = {
  readonly entryTier: WorkspaceCoworkProductTier;
  readonly monitorOption?: WorkspaceProductMonitorOption;
};

const hasNoMonitorTag = (tableTags: ReadonlySet<string>) => {
  for (const tag of tableTags) {
    if (tag.startsWith("monitor:")) return false;
  }
  return true;
};

const hasExactMonitorConfigurationTags = (
  tableTags: ReadonlySet<string>,
  monitorOption: WorkspaceProductMonitorOption
) => {
  const expectedTags = workspaceProductMonitorOptionTableTags[monitorOption];
  if (!expectedTags.every((tag) => tableTags.has(tag))) return false;
  // Fail closed on unknown or contradictory monitor tags: a configured
  // workstation must carry exactly the chosen configuration's monitor tags.
  for (const tag of tableTags) {
    if (tag.startsWith("monitor:") && !expectedTags.includes(tag)) return false;
  }
  return true;
};

/**
 * Shared saleable-offer candidate predicate used by BOTH availability and
 * authoritative table assignment. Partial monitor tagging fails closed: any
 * `monitor:` tag excludes a table from no-addon queries, and a configured
 * addon query requires exactly the chosen configuration's monitor-tag set.
 */
export const isWorkspaceCoworkTableCandidate = (
  tableTags: ReadonlySet<string>,
  query: WorkspaceCoworkTableCandidateQuery
) => {
  if (query.entryTier === "open-space") {
    return (
      tableTags.has(workspaceCoworkOpenSpaceTableTag) &&
      hasNoMonitorTag(tableTags)
    );
  }

  if (!tableTags.has(workspaceCoworkReservedDeskTableTag)) return false;

  if (!query.monitorOption) return hasNoMonitorTag(tableTags);

  return hasExactMonitorConfigurationTags(tableTags, query.monitorOption);
};

/**
 * Historical-only predicate: legacy tiers keep their `tier:${tier}` tags on
 * decode, reconcile, fulfillment, and cancellation paths. It must never serve
 * a new saleable request.
 */
export const isWorkspaceCoworkHistoricalTableCandidate = (
  tableTags: ReadonlySet<string>,
  tier: WorkspaceCoworkProductTier
) =>
  workspaceCoworkHistoricalTiers.some((historical) => historical === tier) &&
  tableTags.has(`tier:${tier}`);

/** Whether a table carries the label of a saleable cowork offer. */
export const isWorkspaceCoworkTable = (tableTags: ReadonlySet<string>) =>
  tableTags.has(workspaceCoworkOpenSpaceTableTag) ||
  tableTags.has(workspaceCoworkReservedDeskTableTag);

const fallbackRoomKey = "__workspace-table-selection:fallback-room__";

const tableNameCollator = new Intl.Collator("en", {
  numeric: true,
  sensitivity: "base",
});

const workspaceTableSeatCapacitySchema = Schema.String.check(
  Schema.makeFilter((value) =>
    Option.exists(BigDecimal.fromString(value.trim()), BigDecimal.isInteger)
  )
)
  .pipe(
    Schema.decodeTo(
      Schema.Int.check(Schema.isGreaterThan(0)),
      SchemaTransformation.numberFromString
    )
  )
  .annotate({
    identifier: "WorkspaceTableSeatCapacity",
    description:
      "Positive integer seat capacity configured on a Dotypos table.",
  });

export interface WorkspaceTableCandidate {
  readonly table: DotyposTable;
  readonly seatCapacity: number;
}

const compareWorkspaceTables = (left: DotyposTable, right: DotyposTable) => {
  const nameComparison = tableNameCollator.compare(left.name, right.name);

  if (nameComparison !== 0) return nameComparison;

  return left.id.localeCompare(right.id);
};

export const getWorkspaceTableCandidates = (
  tables: readonly DotyposTable[],
  requiredTags: readonly string[]
) => tables.filter((table) => isAssignableWorkspaceTable(table, requiredTags));

export const getWorkspaceTableCandidatesByPredicate = (
  tables: readonly DotyposTable[],
  isCandidateTable: (tableTags: ReadonlySet<string>) => boolean
) =>
  tables.filter((table) => {
    if (table.enabled !== true || table.display !== true) return false;

    return isCandidateTable(new Set(table.tags ?? []));
  });

/** A Dotypos workspace table reports a seat capacity Workspace can't use. */
export class InvalidDotyposTableSeats extends Data.TaggedError(
  "InvalidDotyposTableSeats"
)<{
  readonly tableId: DotyposTableId;
  readonly message: string;
  readonly cause?: unknown;
}> {}

const decodeSeatCapacity = Schema.decodeUnknownResult(
  workspaceTableSeatCapacitySchema
);

/** A table's configured seat capacity, or why Workspace can't use it. */
export const decodeTableSeatCapacity = (table: DotyposTable) =>
  Result.mapError(
    decodeSeatCapacity(table.seats),
    (cause) =>
      new InvalidDotyposTableSeats({
        tableId: table.id,
        message: `Dotypos workspace table ${table.id} has an invalid seat capacity.`,
        cause,
      })
  );

export const getWorkspaceTableSeatCapacity = Effect.fn(
  "WorkspaceTable.getSeatCapacity"
)((table: DotyposTable) => Effect.fromResult(decodeTableSeatCapacity(table)));

/**
 * Decodes every candidate's seat capacity, failing on the first table (in
 * candidate order) whose capacity is invalid.
 */
export const decodeTableCandidates = (
  tables: readonly DotyposTable[]
): Result.Result<
  readonly WorkspaceTableCandidate[],
  InvalidDotyposTableSeats
> => {
  const candidates: WorkspaceTableCandidate[] = [];

  for (const table of tables) {
    const seatCapacity = decodeTableSeatCapacity(table);
    if (Result.isFailure(seatCapacity))
      return Result.fail(seatCapacity.failure);
    candidates.push({ table, seatCapacity: seatCapacity.success });
  }

  return Result.succeed(candidates);
};

export const hasCandidateCapacity = (
  candidates: readonly WorkspaceTableCandidate[],
  occupancyByTableId: ReadonlyMap<DotyposTableId, number>,
  seats = workspaceBookingSeatCount,
  requireEmpty = false
) =>
  candidates.some((candidate) =>
    hasWorkspaceTableCapacity(
      candidate,
      occupancyByTableId,
      seats,
      requireEmpty
    )
  );

export const hasAvailableWorkspaceTableCandidate = (
  tables: readonly DotyposTable[],
  requiredTags: readonly string[],
  occupancyByTableId: ReadonlyMap<DotyposTableId, number>,
  seats = workspaceBookingSeatCount,
  requireEmpty = false
) =>
  decodeWorkspaceTableCandidates(
    getWorkspaceTableCandidates(tables, requiredTags)
  ).pipe(
    Effect.map((candidates) =>
      hasCandidateCapacity(candidates, occupancyByTableId, seats, requireEmpty)
    )
  );

export const selectWorkspaceTableFromCandidates = (
  candidates: readonly DotyposTable[],
  allTables: readonly DotyposTable[],
  occupancyByTableId: ReadonlyMap<DotyposTableId, number>,
  seats = workspaceBookingSeatCount,
  requireEmpty = false,
  rankingOccupancyByTableId: ReadonlyMap<
    DotyposTableId,
    number
  > = occupancyByTableId
) =>
  decodeWorkspaceTableCandidates(candidates).pipe(
    Effect.map((decodedCandidates) =>
      selectDecodedWorkspaceTableFromCandidates(
        decodedCandidates,
        allTables,
        occupancyByTableId,
        rankingOccupancyByTableId,
        seats,
        requireEmpty
      )
    )
  );

/** Preserve whole tables for Team Table bookings where solo seating allows. */
export const getOpenSpaceTablePlacementPriority = (
  table: DotyposTable,
  occupied: boolean
) => {
  if (!table.tags?.includes(workspaceTableReservationTableTag)) return 0;
  return occupied ? 1 : 2;
};

export const selectOpenSpaceTableFromCandidates = (
  candidates: readonly DotyposTable[],
  allTables: readonly DotyposTable[],
  occupancyByTableId: ReadonlyMap<DotyposTableId, number>
) =>
  decodeWorkspaceTableCandidates(candidates).pipe(
    Effect.map((decodedCandidates) =>
      selectDecodedWorkspaceTableFromCandidates(
        decodedCandidates,
        allTables,
        occupancyByTableId,
        occupancyByTableId,
        workspaceBookingSeatCount,
        false,
        (table) =>
          getOpenSpaceTablePlacementPriority(
            table,
            (occupancyByTableId.get(table.id) ?? 0) > 0
          )
      )
    )
  );

const selectDecodedWorkspaceTableFromCandidates = (
  candidates: readonly WorkspaceTableCandidate[],
  allTables: readonly DotyposTable[],
  occupancyByTableId: ReadonlyMap<DotyposTableId, number>,
  rankingOccupancyByTableId: ReadonlyMap<DotyposTableId, number>,
  seats: number,
  requireEmpty: boolean,
  getPriority: (table: DotyposTable) => number = () => 0
) => {
  const scoringTablesByRoom = getWorkspaceScoringTablesByRoom(allTables);
  const maxDistanceByRoom =
    getWorkspaceTableMaxDistanceByRoom(scoringTablesByRoom);
  let selectedTable: DotyposTable | undefined;
  let selectedPriority = Number.POSITIVE_INFINITY;
  let selectedScore = Number.NEGATIVE_INFINITY;

  for (const candidate of candidates) {
    const { table } = candidate;
    if (
      !hasWorkspaceTableCapacity(
        candidate,
        occupancyByTableId,
        seats,
        requireEmpty
      )
    ) {
      continue;
    }

    const priority = getPriority(table);
    if (priority > selectedPriority) continue;

    const score = scoreWorkspaceTableCandidate(
      table,
      scoringTablesByRoom.get(getWorkspaceTableRoomKey(table)) ?? [],
      maxDistanceByRoom.get(getWorkspaceTableRoomKey(table)) ?? 0,
      rankingOccupancyByTableId
    );
    const scoreComparison = score - selectedScore;

    if (
      !selectedTable ||
      priority < selectedPriority ||
      scoreComparison > 0 ||
      (scoreComparison === 0 &&
        compareWorkspaceTables(table, selectedTable) < 0)
    ) {
      selectedTable = table;
      selectedPriority = priority;
      selectedScore = score;
    }
  }

  return selectedTable;
};

const decodeWorkspaceTableCandidates = (tables: readonly DotyposTable[]) =>
  Effect.fromResult(decodeTableCandidates(tables));

const isAssignableWorkspaceTable = (
  table: DotyposTable,
  requiredTags: readonly string[]
) => {
  if (table.enabled !== true || table.display !== true) return false;

  const tableTags = new Set(table.tags ?? []);
  return requiredTags.every((tag) => tableTags.has(tag));
};

const hasWorkspaceTableCapacity = (
  candidate: WorkspaceTableCandidate,
  occupancyByTableId: ReadonlyMap<DotyposTableId, number>,
  seats: number,
  requireEmpty: boolean
) => {
  const { seatCapacity: capacity, table } = candidate;
  const occupancy = occupancyByTableId.get(table.id) ?? 0;

  if (requireEmpty) return occupancy === 0 && seats <= capacity;

  // Workspace bookings are assigned as whole parties to one table. Splitting a
  // party across multiple tables would need separate assignment logic later.
  return occupancy + seats <= capacity;
};

const scoreWorkspaceTableCandidate = (
  candidate: DotyposTable,
  scoringTables: readonly DotyposTable[],
  maxDistance: number,
  occupancyByTableId: ReadonlyMap<DotyposTableId, number>
) => {
  const candidateOccupancy = occupancyByTableId.get(candidate.id) ?? 0;
  let occupiedSeats = 0;
  let weightedDistanceScore = 0;

  for (const table of scoringTables) {
    const occupancy = occupancyByTableId.get(table.id) ?? 0;
    if (occupancy <= 0) continue;

    const normalizedDistance =
      maxDistance === 0
        ? 0
        : getWorkspaceTableDistance(table, candidate) / maxDistance;

    occupiedSeats += occupancy;
    weightedDistanceScore += occupancy * normalizedDistance ** 2;
  }

  const distanceScore =
    occupiedSeats === 0 ? 0 : weightedDistanceScore / occupiedSeats;

  return distanceScore - 2 * candidateOccupancy ** 2;
};

const getWorkspaceScoringTablesByRoom = (tables: readonly DotyposTable[]) => {
  const scoringTablesByRoom = new Map<string, DotyposTable[]>();

  for (const table of tables) {
    if (!isDisplayableWorkspaceTable(table)) continue;

    const roomKey = getWorkspaceTableRoomKey(table);
    const roomTables = scoringTablesByRoom.get(roomKey);
    if (roomTables) {
      roomTables.push(table);
    } else {
      scoringTablesByRoom.set(roomKey, [table]);
    }
  }

  return scoringTablesByRoom;
};

export const isDisplayableWorkspaceTable = (table: DotyposTable) => {
  if (table.enabled !== true || table.display !== true) return false;

  const tableTags = new Set(table.tags ?? []);
  return workspaceReservationKindSchema.literals.some((kind) =>
    hasWorkspaceReservationTableTag(tableTags, kind)
  );
};

const hasWorkspaceReservationTableTag = (
  tableTags: ReadonlySet<string>,
  kind: WorkspaceReservationKind
) =>
  Match.value({ kind }).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: () =>
        // Display/scoring predicate: recognizes both historical tier tags and
        // the saleable offer labels.
        workspaceCoworkHistoricalTiers.some((tier) =>
          tableTags.has(`tier:${tier}`)
        ) || isWorkspaceCoworkTable(tableTags),
      "meeting-room": () =>
        tableTags.has(workspaceMeetingRoomReservationTableTag),
      office: () => tableTags.has(workspaceOfficeReservationTableTag),
      table: () => tableTags.has(workspaceTableReservationTableTag),
    })
  );

const getWorkspaceTableRoomKey = (table: DotyposTable) =>
  table.locationName ?? fallbackRoomKey;

const getWorkspaceTableMaxDistanceByRoom = (
  scoringTablesByRoom: ReadonlyMap<string, readonly DotyposTable[]>
) => {
  const maxDistanceByRoom = new Map<string, number>();

  for (const [roomKey, tables] of scoringTablesByRoom) {
    maxDistanceByRoom.set(roomKey, getWorkspaceTableMaxDistance(tables));
  }

  return maxDistanceByRoom;
};

const getWorkspaceTableDistance = (left: DotyposTable, right: DotyposTable) =>
  Math.hypot(
    parseCoordinate(left.positionX) - parseCoordinate(right.positionX),
    parseCoordinate(left.positionY) - parseCoordinate(right.positionY)
  );

const getWorkspaceTableMaxDistance = (tables: readonly DotyposTable[]) => {
  let maxDistance = 0;

  for (const left of tables) {
    for (const right of tables) {
      maxDistance = Math.max(
        maxDistance,
        getWorkspaceTableDistance(left, right)
      );
    }
  }

  return maxDistance;
};

const parseCoordinate = (value: string | undefined) => {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
};
