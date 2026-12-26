import type {
  DotyposReadFailure,
  DotyposReservation,
  DotyposReservationId,
  DotyposReservationStatus,
  DotyposWriteFailure,
  IDotyposService,
} from "@deskohub/dotypos";
import { Effect } from "effect";
import { dotyposHoldFixture } from "@/features/reservation/backend/workspace-reservation.test-utils";

/**
 * The Dotypos calls that release a hold, over a test's two spies: what the
 * hold's live status reads as, and its cancellation. A release reads the
 * booking and cancels it as read; late payment uses the spies directly.
 */
export const holdReleaseDotypos = <
  Read extends (
    id: DotyposReservationId
  ) => Effect.Effect<DotyposReservationStatus, DotyposReadFailure>,
  Cancel extends (
    id: DotyposReservationId
  ) => Effect.Effect<void, DotyposWriteFailure>,
>(spies: {
  readonly getReservationStatus: Read;
  readonly cancelReservation: Cancel;
}) => {
  const bookingOf = (
    id: DotyposReservationId,
    status: DotyposReservationStatus
  ): DotyposReservation => ({
    ...dotyposHoldFixture(id),
    note: "Synthetic hold",
    created: "2026-01-01T00:00:00.000000Z",
    versionDate: "2026-01-01T00:00:00.000010Z",
    status,
  });
  return {
    ...spies,
    getReservationWithoutCustomer: (id) =>
      spies
        .getReservationStatus(id)
        .pipe(Effect.map((status) => bookingOf(id, status))),
    setReservationStatusIfMatches: ({
      reservationId,
      expectedCurrentStatus,
      status,
    }) =>
      expectedCurrentStatus === "NEW" && status === "CANCELLED"
        ? spies
            .cancelReservation(reservationId)
            .pipe(Effect.as(bookingOf(reservationId, "CANCELLED")))
        : Effect.die("A release only cancels a booking it read as NEW."),
  } satisfies Partial<IDotyposService>;
};
