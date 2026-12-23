import type { DotyposReservationId, DotyposTableId } from "@deskohub/dotypos";
import { ambiguousPassDayHoldCode } from "@deskohub/workspace-domain/features/passes/pass-day-marker";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  eq,
  gte,
  inArray,
  isNotNull,
  isNull,
  lte,
  sql,
} from "drizzle-orm";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Context, Effect, Layer } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../db/database.service";
import { retryDatabaseRead } from "../../../db/retry-database-read";
import {
  openSpaceTableMoves,
  orders,
  passPurchases,
  unlimitedPassDayMoves,
  workspaceReservations,
} from "../../../db/schema";
import { movablePassDay } from "../../passes/backend/movable-pass-day";
import {
  recordAmbiguousPassDayHolds,
  type UnboundPassDayHold,
} from "../../passes/backend/pass-day-hold-ownership";
import type { PendingPassDayCapacity } from "../../passes/backend/pending-pass-day-capacity";
import { loadTeamTableHoldCapacity } from "../../team-table/backend/team-table-hold-capacity";
import type { LocalTableCapacityClaim } from "./open-space-move-capacity";
import { storedReservationKind } from "./stored-reservation-details";

type CapacityDates = {
  readonly first: Temporal.PlainDate;
  readonly last: Temporal.PlainDate;
};

interface AvailabilityClaimsReader {
  readonly selectExpiredHoldDotyposReservationIds: (input: {
    readonly now: Temporal.Instant;
  }) => Effect.Effect<readonly DotyposReservationId[], EffectDrizzleQueryError>;
  readonly selectLocalTableCapacity: (
    input: CapacityDates
  ) => Effect.Effect<
    readonly LocalTableCapacityClaim[],
    EffectDrizzleQueryError
  >;
  readonly selectPendingPassDayCapacity: (
    input: CapacityDates
  ) => Effect.Effect<
    readonly PendingPassDayCapacity[],
    EffectDrizzleQueryError
  >;
  readonly selectTeamTableDotyposReservationIds: (
    ids: readonly DotyposReservationId[]
  ) => Effect.Effect<readonly DotyposReservationId[], EffectDrizzleQueryError>;
  readonly recordAmbiguousPassDayHolds: (
    holds: readonly UnboundPassDayHold[]
  ) => Effect.Effect<void, EffectDrizzleQueryError>;
}

export const makeAvailabilityClaims = (
  db: WorkspaceDatabaseClient
): AvailabilityClaimsReader => ({
  selectExpiredHoldDotyposReservationIds: Effect.fn(
    "workspaceReservations.selectExpiredHoldDotyposReservationIds"
  )(function* (input: { readonly now: Temporal.Instant }) {
    const rows = yield* db
      .select({
        dotyposReservationId: workspaceReservations.dotyposReservationId,
      })
      .from(workspaceReservations)
      .where(
        and(
          isNull(workspaceReservations.passId),
          eq(workspaceReservations.reservationState, "held"),
          inArray(workspaceReservations.paymentState, [
            "not_started",
            "failed",
            "cancelled",
            "expired",
          ]),
          sql`${workspaceReservations.dotyposReservationId} is not null`,
          lte(workspaceReservations.reservationHoldExpiresAt, input.now)
        )
      );

    return rows.flatMap(({ dotyposReservationId }) =>
      dotyposReservationId ? [dotyposReservationId] : []
    );
  }),
  selectLocalTableCapacity: Effect.fn(
    "workspaceReservations.selectLocalTableCapacity"
  )(function* ({ first, last }: CapacityDates) {
    const rows = yield* db
      .select({
        generation: openSpaceTableMoves.generation,
        attachedAt: openSpaceTableMoves.attachedAt,
        sourceReservationId: openSpaceTableMoves.sourceReservationId,
        sourceTableId: openSpaceTableMoves.sourceTableId,
        targetReservationId: openSpaceTableMoves.targetReservationId,
        targetTableId: openSpaceTableMoves.targetTableId,
        startsAt: openSpaceTableMoves.startsAt,
        endsAt: openSpaceTableMoves.endsAt,
      })
      .from(openSpaceTableMoves)
      .where(
        and(
          isNull(openSpaceTableMoves.settledAt),
          isNotNull(openSpaceTableMoves.attemptedAt),
          gte(
            openSpaceTableMoves.serviceDate,
            plainDateStringSchema.make(first.toString())
          ),
          lte(
            openSpaceTableMoves.serviceDate,
            plainDateStringSchema.make(last.toString())
          )
        )
      );
    const teamTableClaims = yield* loadTeamTableHoldCapacity(db, {
      first,
      last,
    });
    return [
      ...teamTableClaims,
      ...rows.map((row) => ({
        generation: row.attachedAt ? null : row.generation,
        tableId: row.attachedAt ? row.sourceTableId : row.targetTableId,
        reservationId: row.attachedAt
          ? row.sourceReservationId
          : row.targetReservationId,
        startsAt: row.startsAt.epochMilliseconds,
        endsAt: row.endsAt.epochMilliseconds,
      })),
    ];
  }),
  selectPendingPassDayCapacity: Effect.fn(
    "workspaceReservations.selectPendingPassDayCapacity"
  )(function* ({ first, last }: CapacityDates) {
    const dateRange = and(
      gte(
        workspaceReservations.serviceDate,
        plainDateStringSchema.make(first.toString())
      ),
      lte(
        workspaceReservations.serviceDate,
        plainDateStringSchema.make(last.toString())
      )
    );
    const pendingMove = db
      .select({ id: unlimitedPassDayMoves.generation })
      .from(unlimitedPassDayMoves)
      .where(
        and(
          eq(unlimitedPassDayMoves.reservationId, workspaceReservations.id),
          isNull(unlimitedPassDayMoves.settledAt)
        )
      );
    const pendingOpenSpaceMove = db
      .select({
        id: openSpaceTableMoves.generation,
      })
      .from(openSpaceTableMoves)
      .where(
        and(
          eq(openSpaceTableMoves.reservationId, workspaceReservations.id),
          isNull(openSpaceTableMoves.settledAt)
        )
      );
    const passDays = db
      .select({
        passId: passPurchases.id,
        serviceDate: workspaceReservations.serviceDate,
        tableId: workspaceReservations.passDayTableId,
        customerId: workspaceReservations.dotyposCustomerId,
        tier: passPurchases.tier,
        holdRequestedAt: workspaceReservations.passDayHoldRequestedAt,
        holdAmbiguous:
          sql<boolean>`${workspaceReservations.failureCode} is not distinct from ${ambiguousPassDayHoldCode}`.as(
            "hold_ambiguous"
          ),
        holdGeneration: workspaceReservations.passDayHoldGeneration,
        providerReservationId: workspaceReservations.dotyposReservationId,
        movableReservationId: sql<WorkspaceReservationId | null>`case when
                ${movablePassDay} and not exists (${pendingMove})
                and not exists (${pendingOpenSpaceMove})
                then ${workspaceReservations.id} end`.as(
          "movable_reservation_id"
        ),
        moveClaim: sql<boolean>`false`.as("move_claim"),
      })
      .from(workspaceReservations)
      .innerJoin(
        passPurchases,
        eq(passPurchases.id, workspaceReservations.passId)
      )
      .innerJoin(orders, eq(orders.id, passPurchases.id))
      .where(
        and(
          inArray(workspaceReservations.reservationState, [
            "creating_hold",
            "held",
            "confirming",
            "confirmed",
            "cancelling",
            "cancellation_failed",
          ]),
          dateRange
        )
      );
    // Before attachment the destination is reserved. After attachment,
    // the old hold still owns capacity until its release is settled.
    const { attachedAt } = unlimitedPassDayMoves;
    const moveClaims = db
      .select({
        passId: passPurchases.id,
        serviceDate: workspaceReservations.serviceDate,
        tableId: sql<DotyposTableId | null>`case when ${attachedAt} is null
                then ${unlimitedPassDayMoves.targetTableId} else ${unlimitedPassDayMoves.sourceTableId} end`.as(
          "pass_day_table_id"
        ),
        customerId: unlimitedPassDayMoves.customerId,
        tier: passPurchases.tier,
        holdRequestedAt: unlimitedPassDayMoves.requestedAt,
        holdAmbiguous:
          sql<boolean>`${unlimitedPassDayMoves.ambiguousAt} is not null`.as(
            "hold_ambiguous"
          ),
        holdGeneration: sql<string | null>`case when ${attachedAt} is null
                then ${unlimitedPassDayMoves.generation} else ${unlimitedPassDayMoves.sourceGeneration} end`.as(
          "pass_day_hold_generation"
        ),
        providerReservationId:
          sql<DotyposReservationId | null>`case when ${attachedAt} is null
                then ${unlimitedPassDayMoves.targetReservationId} else ${unlimitedPassDayMoves.sourceReservationId} end`.as(
            "dotypos_reservation_id"
          ),
        movableReservationId: sql<WorkspaceReservationId | null>`null::text`.as(
          "movable_reservation_id"
        ),
        moveClaim: sql<boolean>`true`.as("move_claim"),
      })
      .from(unlimitedPassDayMoves)
      .innerJoin(
        workspaceReservations,
        eq(workspaceReservations.id, unlimitedPassDayMoves.reservationId)
      )
      .innerJoin(
        passPurchases,
        eq(passPurchases.id, workspaceReservations.passId)
      )
      .where(and(dateRange, isNull(unlimitedPassDayMoves.settledAt)));
    const rows = yield* passDays.unionAll(moveClaims);

    return rows.flatMap(
      ({ serviceDate, tableId, movableReservationId, moveClaim, ...row }) =>
        serviceDate && tableId
          ? [
              {
                ...row,
                serviceDate,
                tableId,
                ...(movableReservationId && { movableReservationId }),
                ...(moveClaim && { moveClaim: true as const }),
              },
            ]
          : []
    );
  }),
  selectTeamTableDotyposReservationIds: Effect.fn(
    "workspaceReservations.selectTeamTableDotyposReservationIds"
  )(function* (ids) {
    if (ids.length === 0) return [];
    const rows = yield* db
      .select({ id: workspaceReservations.dotyposReservationId })
      .from(workspaceReservations)
      .where(
        and(
          inArray(workspaceReservations.dotyposReservationId, ids),
          eq(storedReservationKind, "table")
        )
      )
      .pipe(retryDatabaseRead);
    return rows.flatMap(({ id }) => (id ? [id] : []));
  }),
  recordAmbiguousPassDayHolds: (holds: readonly UnboundPassDayHold[]) =>
    recordAmbiguousPassDayHolds(db, holds),
});

export class AvailabilityClaims extends Context.Service<
  AvailabilityClaims,
  ReturnType<typeof makeAvailabilityClaims>
>()("@deskohub/workspace-backend/AvailabilityClaims") {
  static Default = Layer.effect(
    this,
    Effect.map(WorkspaceDatabase, ({ db }) => makeAvailabilityClaims(db))
  );
}
