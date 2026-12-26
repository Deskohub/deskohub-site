import type { DotyposReservationId } from "@deskohub/dotypos";
import { and, eq, inArray, isNull } from "drizzle-orm";
import {
  type WorkspaceReservationRow,
  workspaceReservations,
} from "../../../db/schema";

/**
 * Which unpaid booking its customer may replace, for every surface: the
 * website, the app and customer agents. A booking that is paid or being paid is
 * never released to make room for another. Money that arrives after a payment
 * ended doesn't keep the hold: until its recovery marks the booking paid, the
 * booking can be replaced, and the recovery then refunds that money.
 * Availability leaves out only a hold this rule would release.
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

/** The hold of `reservation` a new booking may release, or undefined. */
export const findSupersedableHold = (
  reservation: Parameters<typeof isUnpaidHold>[0]
): DotyposReservationId | undefined =>
  isUnpaidHold(reservation) ? reservation.dotyposReservationId : undefined;

/** `findSupersedableHold` as a condition on `workspace_reservations` rows. */
export const isSupersedableRow = and(
  isNull(workspaceReservations.passId),
  eq(workspaceReservations.reservationState, "held"),
  inArray(workspaceReservations.paymentState, supersedablePaymentStates)
);
