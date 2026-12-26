import type { CustomerCheckoutPeople } from "@deskohub/workspace-customer-api";
import { Data, Option } from "effect";
import { isEmailAddress } from "../../auth/email-address";

/**
 * Who is coming to a private office: the customer ("You") while
 * `contactAttends`, and the people added by email address, in added order.
 * The Workspace checks the list at checkout; the screen only keeps it.
 */
export type ReservationPeople = CustomerCheckoutPeople;

/** The list an office booking opens with, and a rebooked office too: You only. */
export const youOnly: ReservationPeople = {
  contactAttends: true,
  invitees: [],
};

/** One seat per person. */
export const reservationPeopleCount = ({
  contactAttends,
  invitees,
}: ReservationPeople): number => invitees.length + (contactAttends ? 1 : 0);

/** An address as the invitation goes to it: trimmed and lower-cased. */
const addressOf = (typed: string) => typed.trim().toLocaleLowerCase("en-US");

/** What adding a typed address did to the list. */
export type ReservationPersonAddition = Data.TaggedEnum<{
  /** The list with the person added, or You back on it for the customer's own address. */
  Added: { readonly people: ReservationPeople };
  /** Already on the list: the list stays as it was. */
  Listed: Record<never, never>;
  /** Not a whole email address. */
  Invalid: Record<never, never>;
  /** Every seat is taken. */
  Full: Record<never, never>;
}>;
export const ReservationPersonAddition =
  Data.taggedEnum<ReservationPersonAddition>();

/** Whether one more person fits; always while the capacity can't be read. */
export const canAddReservationPerson = (
  people: ReservationPeople,
  maximumSeats: Option.Option<number>
): boolean =>
  Option.match(maximumSeats, {
    onNone: () => true,
    onSome: (most) => reservationPeopleCount(people) < most,
  });

/**
 * Adds the typed address. The customer's own address (`contactEmail`) puts
 * You back on the list instead of inviting them.
 */
export const addReservationPerson = (
  people: ReservationPeople,
  typed: string,
  context: {
    readonly contactEmail: Option.Option<string>;
    readonly maximumSeats: Option.Option<number>;
  }
): ReservationPersonAddition => {
  const address = addressOf(typed);
  if (!isEmailAddress(address)) return ReservationPersonAddition.Invalid();
  const isContact = Option.exists(
    context.contactEmail,
    (email) => addressOf(email) === address
  );
  if (
    isContact
      ? people.contactAttends
      : people.invitees.some((invitee) => addressOf(invitee) === address)
  ) {
    return ReservationPersonAddition.Listed();
  }
  if (!canAddReservationPerson(people, context.maximumSeats)) {
    return ReservationPersonAddition.Full();
  }
  return ReservationPersonAddition.Added({
    people: isContact
      ? { ...people, contactAttends: true }
      : { ...people, invitees: [...people.invitees, address] },
  });
};

/** Whether the draft can keep enough attendees after taking someone off. */
export const canRemoveReservationPerson = (
  people: ReservationPeople,
  minimumAttendees: 0 | 1 = 1
): boolean => reservationPeopleCount(people) > minimumAttendees;

/** The list without You, while it can still meet the draft minimum. */
export const removeYou = (
  people: ReservationPeople,
  minimumAttendees: 0 | 1 = 1
): ReservationPeople =>
  canRemoveReservationPerson(people, minimumAttendees)
    ? { ...people, contactAttends: false }
    : people;

/** The list with You back on it, when a seat is free. */
export const addYou = (
  people: ReservationPeople,
  maximumSeats: Option.Option<number>
): ReservationPeople =>
  people.contactAttends || !canAddReservationPerson(people, maximumSeats)
    ? people
    : { ...people, contactAttends: true };

/** The list without the invited address, while someone else stays on it. */
export const removeInvitee = (
  people: ReservationPeople,
  email: string,
  minimumAttendees: 0 | 1 = 1
): ReservationPeople =>
  canRemoveReservationPerson(people, minimumAttendees)
    ? {
        ...people,
        invitees: people.invitees.filter((invitee) => invitee !== email),
      }
    : people;
