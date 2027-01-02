import type { NormalizedReservationOrder } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";
import { getOfficeReservationIntervalInput } from "@deskohub/workspace-domain/features/reservation/office-reservation";
import {
  getReservationPeopleSeats,
  type ReservationPeople,
  type ReservationPeopleIssue,
  type ValidReservationPeople,
  validateReservationPeople,
} from "@deskohub/workspace-domain/features/reservation-invitees/reservation-people";
import { Data, Effect, Result } from "effect";

/**
 * Why a submitted people list can't book: one of the list's own issues,
 * an office head count that differs from its seats, or a reservation that
 * doesn't support invitees.
 */
export type ReservationPeopleRejection =
  | ReservationPeopleIssue
  | { readonly _tag: "SeatsMismatch" }
  | { readonly _tag: "PeopleNotSupported" };

export class ReservationPeopleRejectedError extends Data.TaggedError(
  "ReservationPeopleRejectedError"
)<{ readonly rejection: ReservationPeopleRejection }> {}

/**
 * Checks the people a submission sends with its reservation, against the
 * reservation's contact email and seats. Office seats equal the head count.
 * A Team Table can have spare seats and defaults to the contact attending.
 * Older Office submissions can still book seats without a people list.
 */
export const validateSubmittedReservationPeople = (
  people: ReservationPeople | undefined,
  reservation: NormalizedReservationOrder
): Effect.Effect<
  ValidReservationPeople | undefined,
  ReservationPeopleRejectedError
> => {
  if (people === undefined) {
    return Effect.succeed(
      reservation.kind === "table"
        ? { contactAttends: true, invitees: [] }
        : undefined
    );
  }
  if (reservation.kind !== "office" && reservation.kind !== "table") {
    return Effect.fail(
      new ReservationPeopleRejectedError({
        rejection: { _tag: "PeopleNotSupported" },
      })
    );
  }
  const checked = validateReservationPeople(people, {
    seatCapacity: reservation.seats,
    contactEmail: reservation.email,
  });
  if (Result.isFailure(checked)) {
    return Effect.fail(
      new ReservationPeopleRejectedError({ rejection: checked.failure })
    );
  }
  return reservation.kind === "table" ||
    getReservationPeopleSeats(checked.success) === reservation.seats
    ? Effect.succeed(checked.success)
    : Effect.fail(
        new ReservationPeopleRejectedError({
          rejection: { _tag: "SeatsMismatch" },
        })
      );
};

/** When an office's access ends: the end of its last booked day in Prague. */
export const getOfficeAccessEndsAt = (reservation: {
  readonly startsOn: string;
  readonly endsOn: string;
}) =>
  Temporal.Instant.from(getOfficeReservationIntervalInput(reservation).endsAt);
