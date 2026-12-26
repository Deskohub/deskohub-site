import type { WorkspaceReservationId } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Option } from "effect";
import { WorkspaceReservationRepository } from "../../../reservation/backend/workspace-reservation.repository";
import {
  type BookedReservationPeople,
  getBookedPeopleQuery,
  ReservationInvitees,
} from "../../../reservation-invitees/backend/reservation-invitees.service";
import type { CheckoutReservationPeople } from "./pay-state-checkout-view";

export const toCheckoutReservationPeople = (
  people: BookedReservationPeople
): CheckoutReservationPeople => ({
  contactAttends: people.contactAttends,
  invitees: people.invitees.map(({ email }) => email),
});

/**
 * Who is coming to a Pay state's order, when it is an office booked with a
 * people list.
 */
export const findCheckoutReservationPeople = Effect.fn(
  "payState.findCheckoutOfficePeople"
)(function* (orderId: WorkspaceReservationId) {
  const reservation = yield* WorkspaceReservationRepository.pipe(
    Effect.flatMap((reservations) => reservations.findById(orderId))
  );
  if (!reservation) return Option.none<CheckoutReservationPeople>();
  const booked = yield* ReservationInvitees.pipe(
    Effect.flatMap((invitees) =>
      invitees.findBookedPeople(getBookedPeopleQuery(reservation))
    )
  );
  return Option.map(booked, toCheckoutReservationPeople);
});
