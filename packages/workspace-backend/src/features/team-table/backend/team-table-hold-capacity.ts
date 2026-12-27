import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import {
  currentInstant,
  plainDateSpanToInstants,
} from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  and,
  eq,
  gt,
  inArray,
  isNotNull,
  isNull,
  lt,
  or,
  sql,
} from "drizzle-orm";
import { Effect } from "effect";
import type { WorkspaceDatabaseClient } from "../../../db/database.service";
import { teamTableHoldClaims, workspaceReservations } from "../../../db/schema";
import type { LocalTableCapacityClaim } from "../../reservation/backend/open-space-move-capacity";

/**
 * Team Table holds that aren't attached to their reservation yet. Once one is
 * attached, its table and times come from Dotypos, where staff can change them.
 */
export const loadTeamTableHoldCapacity = Effect.fnUntraced(function* (
  db: WorkspaceDatabaseClient,
  {
    first,
    last,
  }: { readonly first: Temporal.PlainDate; readonly last: Temporal.PlainDate }
) {
  const { startsAt, endsAt } = plainDateSpanToInstants({
    startsOn: first,
    endsOn: last,
    timeZone: workspaceSiteConstants.location.timeZone,
  });
  const now = yield* currentInstant;
  const claims = yield* db
    .select({ claim: teamTableHoldClaims })
    .from(teamTableHoldClaims)
    .innerJoin(
      workspaceReservations,
      eq(workspaceReservations.id, teamTableHoldClaims.reservationId)
    )
    .where(
      and(
        lt(teamTableHoldClaims.startsAt, endsAt),
        gt(teamTableHoldClaims.endsAt, startsAt),
        gt(teamTableHoldClaims.endsAt, now),
        isNull(teamTableHoldClaims.retiredAt),
        sql`(${workspaceReservations.dotyposReservationId} = any(${teamTableHoldClaims.providerReservationIds})) is not true`,
        or(
          and(
            inArray(teamTableHoldClaims.purpose, [
              "payment_retry",
              "late_payment",
            ]),
            isNull(teamTableHoldClaims.attachedAt)
          ),
          isNotNull(teamTableHoldClaims.cancelRequestedAt),
          eq(workspaceReservations.reservationState, "creating_hold"),
          and(
            eq(workspaceReservations.reservationState, "hold_expired"),
            isNull(workspaceReservations.dotyposReservationId)
          )
        )
      )
    );
  return claims.map(
    ({ claim }) =>
      ({
        generation: null,
        tableId: claim.tableId,
        startsAt: claim.startsAt.epochMilliseconds,
        endsAt: claim.endsAt.epochMilliseconds,
        seats: claim.seats,
        exclusive: true,
      }) satisfies LocalTableCapacityClaim
  );
});
