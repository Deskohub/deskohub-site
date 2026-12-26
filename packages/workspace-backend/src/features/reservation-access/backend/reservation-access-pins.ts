import type {
  ReservationAccessGrantId,
  ReservationAccessPinRetirementReason,
} from "@deskohub/workspace-domain/features/reservation-access/reservation-access";
import { and, eq, isNull } from "drizzle-orm";
import { Effect } from "effect";
import { WorkspaceTransaction } from "../../../db/database.service";
import { reservationAccessPins } from "../../../db/schema";

/**
 * Records that Workspace no longer gives a booking the PIN its grant holds, if
 * it holds one. In the caller's transaction, with the grant's row locked and
 * before the grant changes: until every running release records PINs itself, a
 * database trigger retires whatever the changed grant leaves open.
 */
export const retireCurrentAccessPin = Effect.fnUntraced(function* (input: {
  readonly grantId: ReservationAccessGrantId;
  readonly reason: ReservationAccessPinRetirementReason;
  readonly retiredAt: Temporal.Instant;
}) {
  const { db } = yield* WorkspaceTransaction;
  yield* db
    .update(reservationAccessPins)
    .set({ retiredAt: input.retiredAt, retirementReason: input.reason })
    .where(
      and(
        eq(reservationAccessPins.grantId, input.grantId),
        isNull(reservationAccessPins.retiredAt)
      )
    );
});
