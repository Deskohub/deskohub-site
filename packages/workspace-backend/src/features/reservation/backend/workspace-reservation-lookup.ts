import { withCoworkProductFields } from "@deskohub/workspace-domain/features/reservation/cowork-reservation-product";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import {
  WorkspaceDatabase,
  type WorkspaceDatabaseClient,
} from "../../../db/database.service";
import {
  type WorkspaceReservationRow,
  workspaceReservations,
} from "../../../db/schema";
import {
  decodeRow,
  type WithStoredReservationDetails,
} from "./stored-reservation-details";

const withReservationKindFields = (
  reservation: WithStoredReservationDetails<WorkspaceReservationRow>
) => {
  const reservationWithCoworkFields = withCoworkProductFields(reservation);

  // Compose field enrichments for additional reservation kinds here.
  return reservationWithCoworkFields;
};

export type WorkspaceReservation = ReturnType<typeof withReservationKindFields>;

export const decodeOptionalWorkspaceReservation = (
  reservation: WorkspaceReservationRow | undefined
) =>
  reservation ? decodeWorkspaceReservation(reservation) : Effect.succeed(null);

export const decodeWorkspaceReservation = (
  reservation: WorkspaceReservationRow
) => decodeRow(reservation).pipe(Effect.map(withReservationKindFields));

export const findWorkspaceReservationByIdWithDatabase = Effect.fn(
  "workspaceReservations.findById"
)(
  function* (id: WorkspaceReservationId, db: WorkspaceDatabaseClient) {
    const [reservation] = yield* db
      .select()
      .from(workspaceReservations)
      .where(
        and(
          eq(workspaceReservations.id, id),
          isNull(workspaceReservations.passId)
        )
      )
      .limit(1);
    return yield* decodeOptionalWorkspaceReservation(reservation);
  },
  (effect, reservationId) => effect.pipe(Effect.annotateLogs({ reservationId }))
);

export const findWorkspaceReservationById = (id: WorkspaceReservationId) =>
  Effect.flatMap(WorkspaceDatabase, ({ db }) =>
    findWorkspaceReservationByIdWithDatabase(id, db)
  );
