import { and, eq, isNotNull, sql } from "drizzle-orm";
import { workspaceReservations } from "../../db/schema";
import type { WorkspaceReservation } from "./backend/workspace-reservation-lookup";

/**
 * Whether a restored reservation's customer was told about its cancellation
 * and not yet about the restore. A restore keeps the cancellation email's
 * record until the restoration email goes out or staff decline it. A late
 * payment can also confirm a booking after its cancellation email; its
 * confirmation is newer than that email, and the customer gets it instead.
 */
export const isRestorationEmailOwed = <
  Reservation extends Pick<
    WorkspaceReservation,
    "cancellationEmailSentAt" | "reservationConfirmedAt" | "reservationState"
  >,
>(
  reservation: Reservation
): reservation is Reservation & {
  readonly cancellationEmailSentAt: Temporal.Instant;
} =>
  reservation.reservationState === "confirmed" &&
  reservation.cancellationEmailSentAt !== null &&
  reservation.reservationConfirmedAt !== null &&
  Temporal.Instant.compare(
    reservation.cancellationEmailSentAt,
    reservation.reservationConfirmedAt
  ) > 0;

/** `isRestorationEmailOwed` in SQL. */
export const restorationEmailOwedCondition = and(
  eq(workspaceReservations.reservationState, "confirmed"),
  isNotNull(workspaceReservations.cancellationEmailSentAt),
  sql`${workspaceReservations.cancellationEmailSentAt} > ${workspaceReservations.reservationConfirmedAt}`
);
