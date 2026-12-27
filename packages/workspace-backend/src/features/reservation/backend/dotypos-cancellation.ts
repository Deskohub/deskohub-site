import {
  type DotyposReservation,
  DotyposTimestampFromString,
} from "@deskohub/dotypos";
import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { getWorkspaceDate } from "@deskohub/workspace-domain/features/reservation/reservation-date";
import { and, desc, eq } from "drizzle-orm";
import { Effect, Option, Schema } from "effect";
import type { WorkspaceDatabaseClient } from "../../../db/database.service";
import {
  type ReservationState,
  reservationAuditEvents,
} from "../../../db/schema";
import { hasReturnableEntry } from "../../passes/backend/entry-pack-redemption";
import { findReservationEntryClaim } from "../../passes/backend/reservation-entry-claim";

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

/**
 * Whether the cancellation a restore undid had given the booking's Entry pack
 * entry back, which the restore then spent again. No record keeps it, so it
 * follows the rule the cancellation used: asked for by the end of the booked
 * day, or staff said Dotypos cancelled it by then.
 */
export const retookReturnedEntry = Effect.fn("retookReturnedEntry")(function* (
  db: WorkspaceDatabaseClient,
  {
    cancelledAt,
    reservationId,
  }: {
    readonly cancelledAt: Temporal.Instant;
    readonly reservationId: WorkspaceReservationId;
  }
) {
  const claim = yield* findReservationEntryClaim(db, reservationId);
  if (claim?.status !== "consumed") return false;
  const [completion] = yield* db
    .select({ cancelledInTime: reservationAuditEvents.cancelledInTime })
    .from(reservationAuditEvents)
    .where(
      and(
        eq(reservationAuditEvents.reservationId, reservationId),
        eq(reservationAuditEvents.reason, "cancellation_completed")
      )
    )
    .orderBy(desc(reservationAuditEvents.occurredAt))
    .limit(1);
  if (completion?.cancelledInTime) return true;
  const requestedAt = yield* findCancellationRequestedAt(db, reservationId);
  return isByEndOfDay(
    requestedAt ?? cancelledAt,
    Temporal.PlainDate.from(claim.date)
  );
});

/** Staff's answer the latest completed cancellation relied on, if any. */
export const findCancelledInTimeAnswer = Effect.fnUntraced(function* (
  db: WorkspaceDatabaseClient,
  reservationId: WorkspaceReservationId
) {
  const [completed] = yield* db
    .select({ answer: reservationAuditEvents.cancelledInTime })
    .from(reservationAuditEvents)
    .where(
      and(
        eq(reservationAuditEvents.reservationId, reservationId),
        eq(reservationAuditEvents.reason, "cancellation_completed")
      )
    )
    .orderBy(desc(reservationAuditEvents.occurredAt))
    .limit(1);
  return completed?.answer ?? null;
});

/** When Dotypos last changed the booking, whatever the change; undefined when it doesn't say. */
export const readDotyposChangedAt = ({
  versionDate,
}: Pick<DotyposReservation, "versionDate">) =>
  Option.getOrUndefined(
    Option.map(
      Schema.decodeUnknownOption(DotyposTimestampFromString)(versionDate),
      (microseconds) =>
        Temporal.Instant.fromEpochNanoseconds(microseconds * BigInt(1000))
    )
  );

/**
 * When a booking cancelled in Dotypos was cancelled, as far as its dates show.
 * It was cancelled by the time Workspace first saw it (`seenAt`) and by its
 * last change (`changedAt`), so either in time settles it. A last change after
 * that first sighting was another edit, such as a note, and hides when the
 * cancellation was made.
 */
export const judgeDotyposCancellation = ({
  bookedDay,
  changedAt,
  seenAt,
}: {
  readonly bookedDay: Temporal.PlainDate;
  readonly changedAt: Temporal.Instant | undefined;
  readonly seenAt: Temporal.Instant;
}): "in-time" | "late" | "unknown" => {
  if (
    isByEndOfDay(seenAt, bookedDay) ||
    (changedAt && isByEndOfDay(changedAt, bookedDay))
  )
    return "in-time";
  return changedAt && Temporal.Instant.compare(changedAt, seenAt) <= 0
    ? "late"
    : "unknown";
};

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
