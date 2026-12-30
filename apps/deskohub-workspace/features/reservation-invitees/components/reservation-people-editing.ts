import { Result } from "effect";
import {
  canAddReservationPerson,
  checkInviteeEmail,
  getReservationPeopleSeats,
  InviteeEmail,
  type InviteeEmailRejection,
  type ReservationPeople,
} from "@/features/reservation-invitees/reservation-people";

/** A new office booking: only the contact, the "You" row, is coming. */
export const initialReservationPeople: ReservationPeople = {
  contactAttends: true,
  invitees: [],
};

/** Why the booking form can't add an address: it is rejected, or the office is full. */
export type ReservationInviteeAdditionRejection =
  | InviteeEmailRejection
  | "full";

/**
 * Adds one typed address to the end of the list, trimmed and lower-cased.
 * `contactEmail` is the contact's address once the form knows it.
 */
export const addReservationInvitee = (
  people: ReservationPeople,
  candidate: string,
  context: { readonly seatCapacity: number; readonly contactEmail?: string }
): Result.Result<ReservationPeople, ReservationInviteeAdditionRejection> => {
  if (!canAddReservationPerson(people, context.seatCapacity)) {
    return Result.fail("full");
  }
  return Result.map(
    checkInviteeEmail(candidate, {
      invitees: people.invitees.map((invitee) => InviteeEmail.make(invitee)),
      contactEmail: context.contactEmail,
    }),
    (invitee) => ({ ...people, invitees: [...people.invitees, invitee] })
  );
};

export const removeReservationInvitee = (
  people: ReservationPeople,
  invitee: string
): ReservationPeople => ({
  ...people,
  invitees: people.invitees.filter((email) => email !== invitee),
});

/** The contact stays the booker and keeps their emails; they only take no seat. */
export const removeReservationContact = (
  people: ReservationPeople
): ReservationPeople => ({
  ...people,
  contactAttends: false,
});

export const restoreReservationContact = (
  people: ReservationPeople
): ReservationPeople => ({
  ...people,
  contactAttends: true,
});

/** At least one person must stay on the list. */
export const canRemoveReservationPerson = (people: ReservationPeople) =>
  getReservationPeopleSeats(people) > 1;
