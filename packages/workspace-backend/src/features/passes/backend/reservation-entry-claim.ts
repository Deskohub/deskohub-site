import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { eq } from "drizzle-orm";
import { Effect } from "effect";
import type { WorkspaceDatabaseClient } from "../../../db/database.service";
import { passEntryClaims } from "../../../db/schema";
export const findReservationEntryClaim = Effect.fn("findReservationEntryClaim")(
  function* (
    db: WorkspaceDatabaseClient,
    reservationId: WorkspaceReservationId
  ) {
    const [claim] = yield* db
      .select()
      .from(passEntryClaims)
      .where(eq(passEntryClaims.reservationId, reservationId));
    return claim;
  }
);
