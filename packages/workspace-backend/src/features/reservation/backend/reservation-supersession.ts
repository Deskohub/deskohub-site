import type { DotyposReservationId } from "@deskohub/dotypos";
import { and, eq, inArray, isNull, notExists, sql } from "drizzle-orm";
import { Effect } from "effect";
import {
  latePaymentRecoveries,
  type WorkspaceReservationRow,
  workspaceReservations,
} from "../../../db/schema";

/**
 * Which unpaid booking its customer may replace, for every surface: the
 * website, the app and customer agents. A booking that is paid or being paid,
 * or whose ended payment received money late, is never released to make room
 * for another. Availability leaves out only a hold this rule would release.
 */

const supersedablePaymentStates = [
  "not_started",
  "failed",
  "cancelled",
  "expired",
] as const satisfies readonly WorkspaceReservationRow["paymentState"][];

type SupersedableReservation = {
  readonly dotyposReservationId: DotyposReservationId;
};

const isUnpaidHold = <
  Reservation extends Pick<
    WorkspaceReservationRow,
    "dotyposReservationId" | "passId" | "paymentState" | "reservationState"
  >,
>(
  reservation: Reservation
): reservation is Reservation & SupersedableReservation =>
  reservation.reservationState === "held" &&
  reservation.passId === null &&
  supersedablePaymentStates.some(
    (paymentState) => paymentState === reservation.paymentState
  ) &&
  reservation.dotyposReservationId !== null;

/**
 * The hold of `reservation` a new booking may release, or undefined while the
 * reservation keeps it. `hasLatePayment` is read only for an unpaid hold.
 */
export const findSupersedableHold = <E, R>(
  reservation: Parameters<typeof isUnpaidHold>[0],
  hasLatePayment: Effect.Effect<boolean, E, R>
): Effect.Effect<DotyposReservationId | undefined, E, R> =>
  isUnpaidHold(reservation)
    ? Effect.map(hasLatePayment, (late) =>
        late ? undefined : reservation.dotyposReservationId
      )
    : Effect.undefined;

/**
 * A payment that settled late on one of the order's earlier attempts is
 * being recovered or was refunded: the order admits no new payment, so a
 * retry never charges it again while that recovery decides, and its hold
 * isn't released for another booking.
 */
export const noLatePaymentRecovery = notExists(
  sql`(select 1 from ${latePaymentRecoveries} where ${latePaymentRecoveries.workspaceReservationId} = ${workspaceReservations.id})`
);

/** `findSupersedableHold` as a condition on `workspace_reservations` rows. */
export const isSupersedableRow = and(
  isNull(workspaceReservations.passId),
  eq(workspaceReservations.reservationState, "held"),
  inArray(workspaceReservations.paymentState, supersedablePaymentStates),
  noLatePaymentRecovery
);
