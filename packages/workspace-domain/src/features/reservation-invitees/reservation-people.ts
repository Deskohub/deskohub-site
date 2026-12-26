import { Data, Option, Result, Schema } from "effect";
import { makeReservationContactSchemas } from "../reservation/reservation-contact";
import { InviteeEmail } from "./invitee-email";

/**
 * Who is coming to an Office or Team Table reservation: the contact (the
 * "You" row) while they attend, and the people added by email address.
 */
export const reservationPeopleSchema = Schema.Struct({
  contactAttends: Schema.Boolean,
  invitees: Schema.Array(Schema.String),
}).annotate({
  identifier: "ReservationPeople",
  description:
    "Who is coming to the reservation: the contact and the people invited by email.",
});
export type ReservationPeople = typeof reservationPeopleSchema.Type;

/** `ReservationPeople` whose invitees passed `validateReservationPeople`. */
export type ValidReservationPeople = {
  readonly contactAttends: boolean;
  readonly invitees: ReadonlyArray<InviteeEmail>;
};

export { InviteeEmail };

/**
 * Why an invitee's address can't be added: it isn't an email address, it is
 * already on the list, or it is the contact's own address, which belongs on
 * the "You" row instead.
 */
export type InviteeEmailRejection = "invalid" | "duplicate" | "contact";

export type ReservationPeopleIssue = Data.TaggedEnum<{
  /** Neither the contact nor anyone else is coming. */
  NoPeople: Record<never, never>;
  /** More people than the reservation has seats. */
  OverCapacity: { readonly seatCapacity: number };
  /** The invitee at `index` (in submitted order) can't be added. */
  InviteeRejected: {
    readonly index: number;
    readonly reason: InviteeEmailRejection;
  };
}>;
export const ReservationPeopleIssue = Data.taggedEnum<ReservationPeopleIssue>();

type PeopleCount = {
  readonly contactAttends: boolean;
  readonly invitees: ReadonlyArray<unknown>;
};

/** The seats a list of people takes: one per person. */
export const getReservationPeopleSeats = ({
  contactAttends,
  invitees,
}: PeopleCount) => invitees.length + (contactAttends ? 1 : 0);

/** Whether one more person still fits in an office of `seatCapacity` seats. */
export const canAddReservationPerson = (
  people: PeopleCount,
  seatCapacity: number
) => getReservationPeopleSeats(people) < seatCapacity;

/**
 * Checks one address before it joins `invitees`. `contactEmail` is the
 * contact's address once known; a signed-out website booker enters it only
 * at the contact step, so the server checks the whole list again with it.
 */
export const checkInviteeEmail = (
  candidate: string,
  context: {
    readonly invitees: ReadonlyArray<InviteeEmail>;
    readonly contactEmail?: string;
  }
): Result.Result<InviteeEmail, InviteeEmailRejection> => {
  const decoded = decodeEmail(candidate);
  if (Result.isFailure(decoded)) return Result.fail("invalid");

  const email = InviteeEmail.make(decoded.success.toLowerCase());
  if (context.invitees.includes(email)) return Result.fail("duplicate");
  if (
    context.contactEmail !== undefined &&
    context.contactEmail.trim().toLowerCase() === email
  ) {
    return Result.fail("contact");
  }
  return Result.succeed(email);
};

/**
 * Checks a submitted list: every invitee in order, then that at least one
 * person is coming and that everyone fits in the booked seats.
 */
export const validateReservationPeople = (
  people: ReservationPeople,
  context: { readonly seatCapacity: number; readonly contactEmail?: string }
): Result.Result<ValidReservationPeople, ReservationPeopleIssue> => {
  const invitees: InviteeEmail[] = [];
  for (const [index, candidate] of people.invitees.entries()) {
    const checked = checkInviteeEmail(candidate, {
      invitees,
      contactEmail: context.contactEmail,
    });
    if (Result.isFailure(checked)) {
      return Result.fail(
        ReservationPeopleIssue.InviteeRejected({
          index,
          reason: checked.failure,
        })
      );
    }
    invitees.push(checked.success);
  }

  const valid = { contactAttends: people.contactAttends, invitees };
  const seats = getReservationPeopleSeats(valid);
  if (seats === 0) return Result.fail(ReservationPeopleIssue.NoPeople());
  if (seats > context.seatCapacity) {
    return Result.fail(
      ReservationPeopleIssue.OverCapacity({
        seatCapacity: context.seatCapacity,
      })
    );
  }
  return Result.succeed(valid);
};

/**
 * Who is coming, as the booker sees them. A booking without a saved
 * attendance choice or with a purged address has no complete people list.
 * Office can also detect a deleted address from the fixed head count.
 */
export const getBookedReservationPeople = <
  Invitee extends { readonly email: InviteeEmail | null },
>(booking: {
  readonly contactAttends: boolean | null;
  readonly seats: number;
  readonly invitees: ReadonlyArray<Invitee>;
  readonly kind?: "office" | "table";
}): Option.Option<{
  readonly contactAttends: boolean;
  readonly invitees: ReadonlyArray<Invitee & { readonly email: InviteeEmail }>;
}> => {
  const { contactAttends, seats } = booking;
  if (contactAttends === null) return Option.none();
  const invitees = booking.invitees.filter(
    (invitee): invitee is Invitee & { readonly email: InviteeEmail } =>
      invitee.email !== null
  );
  const occupied = getReservationPeopleSeats({ contactAttends, invitees });
  const fits =
    booking.kind === "table" ? occupied <= seats : occupied === seats;
  return invitees.length === booking.invitees.length && fits
    ? Option.some({ contactAttends, invitees })
    : Option.none();
};

const decodeEmail = Schema.decodeUnknownResult(
  makeReservationContactSchemas().email
);
