import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { and, desc, eq } from "drizzle-orm";
import { Effect } from "effect";
import type { WorkspaceDatabaseClient } from "../../../db/database.service";
import {
  type ReservationState,
  reservationAuditEvents,
} from "../../../db/schema";
import { hasReturnableEntry } from "../../passes/backend/entry-pack-redemption";

/** Whether `at` falls before the booked Prague day ended. */
export const isByEndOfDay = (
  at: Temporal.Instant,
  bookedDay: Temporal.PlainDate
) => Temporal.PlainDate.compare(getWorkspaceDate(at), bookedDay) <= 0;

/**
 * When staff first asked for the cancellation under way. Retries after a
 * failed step record their own events; a booking cancelled again after a
 * restore starts over.
 */
export const findCancellationRequestedAt = Effect.fnUntraced(function* (
  db: WorkspaceDatabaseClient,
  reservationId: WorkspaceReservationId
) {
  const [request] = yield* db
    .select({ occurredAt: reservationAuditEvents.occurredAt })
    .from(reservationAuditEvents)
    .where(
      and(
        eq(reservationAuditEvents.reservationId, reservationId),
        eq(reservationAuditEvents.reason, "operator_cancellation")
      )
    )
    .orderBy(desc(reservationAuditEvents.occurredAt))
    .limit(1);
  return request?.occurredAt;
});

/** The states in which Workspace holds a booking Dotypos may cancel. */
export const dotyposWatchedReservationStates = [
  "held",
  "hold_expired",
  "confirming",
  "confirmed",
] as const satisfies readonly ReservationState[];

/** Workspace's own cancellation is running or stopped part way. */
export const isWorkspaceCancelling = (state: ReservationState) =>
  state === "cancelling" || state === "cancellation_failed";

/**
 * Whether staff must say if a booking cancelled in Dotypos was cancelled
 * before its day ended: Workspace first saw the cancellation later, and an
 * Entry pack entry could still go back. `seenAt` is null when Workspace never
 * saw one it didn't make itself.
 */
export const asksCancelledInTime = Effect.fn("asksCancelledInTime")(function* (
  db: WorkspaceDatabaseClient,
  {
    bookedDay,
    reservation,
    seenAt,
  }: {
    readonly bookedDay: Temporal.PlainDate;
    readonly reservation: {
      readonly id: WorkspaceReservationId;
      readonly reservationState: ReservationState;
    };
    readonly seenAt: Temporal.Instant | null;
  }
) {
  if (!seenAt || isByEndOfDay(seenAt, bookedDay)) return false;
  if (isWorkspaceCancelling(reservation.reservationState)) {
    const requestedAt = yield* findCancellationRequestedAt(db, reservation.id);
    if (requestedAt && isByEndOfDay(requestedAt, bookedDay)) return false;
  }
  return yield* hasReturnableEntry(db, reservation.id);
});
