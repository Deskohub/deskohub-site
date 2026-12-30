import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Option, Result } from "effect";
import {
  canAddReservationPerson,
  checkInviteeEmail,
  getBookedReservationPeople,
  getReservationPeopleSeats,
  InviteeEmail,
  ReservationPeopleIssue,
  validateReservationPeople,
} from "./reservation-people";

const contactEmail = testEmailAddress("office-contact");
const jana = testEmailAddress("office-jana");
const petr = testEmailAddress("office-petr");

// Capacities other than the live office's, so a hard-coded maximum fails.
const seatCapacity = 4;

describe("getReservationPeopleSeats", () => {
  test("counts the contact only while they attend", () => {
    expect(
      getReservationPeopleSeats({ contactAttends: true, invitees: [] })
    ).toBe(1);
    expect(
      getReservationPeopleSeats({
        contactAttends: true,
        invitees: [jana, petr],
      })
    ).toBe(3);
    expect(
      getReservationPeopleSeats({
        contactAttends: false,
        invitees: [jana, petr],
      })
    ).toBe(2);
  });
});

describe("canAddReservationPerson", () => {
  test("allows another person until the office capacity is reached", () => {
    expect(
      canAddReservationPerson({ contactAttends: true, invitees: [jana] }, 3)
    ).toBe(true);
    expect(
      canAddReservationPerson(
        { contactAttends: true, invitees: [jana, petr] },
        3
      )
    ).toBe(false);
    expect(
      canAddReservationPerson(
        { contactAttends: false, invitees: [jana, petr] },
        3
      )
    ).toBe(true);
  });
});

describe("checkInviteeEmail", () => {
  test("trims and lower-cases an accepted address", () => {
    const result = checkInviteeEmail(`  ${jana.toUpperCase()} `, {
      invitees: [],
    });

    expect(result).toEqual(Result.succeed(InviteeEmail.make(jana)));
  });

  test("rejects an address that isn't an email address", () => {
    expect(checkInviteeEmail("jana.novak", { invitees: [] })).toEqual(
      Result.fail("invalid")
    );
    expect(checkInviteeEmail("   ", { invitees: [] })).toEqual(
      Result.fail("invalid")
    );
  });

  test("rejects an address already on the list, whatever its case", () => {
    expect(
      checkInviteeEmail(jana.toUpperCase(), {
        invitees: [InviteeEmail.make(jana)],
      })
    ).toEqual(Result.fail("duplicate"));
  });

  test("rejects the contact's own address", () => {
    expect(
      checkInviteeEmail(contactEmail, {
        invitees: [],
        contactEmail: ` ${contactEmail.toUpperCase()}`,
      })
    ).toEqual(Result.fail("contact"));
  });

  test("accepts any valid address while the contact is unknown", () => {
    expect(
      Result.isSuccess(checkInviteeEmail(contactEmail, { invitees: [] }))
    ).toBe(true);
  });
});

describe("validateReservationPeople", () => {
  test("normalizes the invitees and keeps their order", () => {
    const result = validateReservationPeople(
      { contactAttends: false, invitees: [` ${petr.toUpperCase()}`, jana] },
      { seatCapacity, contactEmail }
    );

    expect(result).toEqual(
      Result.succeed({
        contactAttends: false,
        invitees: [InviteeEmail.make(petr), InviteeEmail.make(jana)],
      })
    );
  });

  test("accepts the contact alone", () => {
    expect(
      Result.isSuccess(
        validateReservationPeople(
          { contactAttends: true, invitees: [] },
          { seatCapacity: 1 }
        )
      )
    ).toBe(true);
  });

  test("needs at least one person", () => {
    expect(
      validateReservationPeople(
        { contactAttends: false, invitees: [] },
        { seatCapacity }
      )
    ).toEqual(Result.fail(ReservationPeopleIssue.NoPeople()));
  });

  test("refuses more people than the office capacity", () => {
    expect(
      validateReservationPeople(
        { contactAttends: true, invitees: [jana, petr] },
        { seatCapacity: 2 }
      )
    ).toEqual(
      Result.fail(ReservationPeopleIssue.OverCapacity({ seatCapacity: 2 }))
    );
    expect(
      Result.isSuccess(
        validateReservationPeople(
          { contactAttends: false, invitees: [jana, petr] },
          { seatCapacity: 2 }
        )
      )
    ).toBe(true);
  });

  test("names the first rejected invitee by position", () => {
    expect(
      validateReservationPeople(
        { contactAttends: true, invitees: [jana, "not-an-address", petr] },
        { seatCapacity }
      )
    ).toEqual(
      Result.fail(
        ReservationPeopleIssue.InviteeRejected({ index: 1, reason: "invalid" })
      )
    );
  });

  test("rejects a repeated invitee and the contact's own address", () => {
    expect(
      validateReservationPeople(
        { contactAttends: true, invitees: [jana, jana.toUpperCase()] },
        { seatCapacity }
      )
    ).toEqual(
      Result.fail(
        ReservationPeopleIssue.InviteeRejected({
          index: 1,
          reason: "duplicate",
        })
      )
    );
    expect(
      validateReservationPeople(
        { contactAttends: false, invitees: [jana, contactEmail] },
        { seatCapacity, contactEmail }
      )
    ).toEqual(
      Result.fail(
        ReservationPeopleIssue.InviteeRejected({ index: 1, reason: "contact" })
      )
    );
  });
});

describe("getBookedReservationPeople", () => {
  const invitee = (id: string, email: string | null) => ({
    id,
    email: email === null ? null : InviteeEmail.make(email),
  });

  test("lists the booked people while every address is kept", () => {
    expect(
      getBookedReservationPeople({
        contactAttends: false,
        seats: 2,
        invitees: [invitee("a", jana), invitee("b", petr)],
      })
    ).toEqual(
      Option.some({
        contactAttends: false,
        invitees: [
          { id: "a", email: InviteeEmail.make(jana) },
          { id: "b", email: InviteeEmail.make(petr) },
        ],
      })
    );
  });

  test("lists nothing once retention reduced or deleted an invitee", () => {
    // The contact didn't attend; one invitee is now only a registered
    // customer link and the other was deleted. Counting the rest must never
    // turn the contact into an attendee.
    expect(
      getBookedReservationPeople({
        contactAttends: false,
        seats: 2,
        invitees: [invitee("a", null)],
      })
    ).toEqual(Option.none());
    expect(
      getBookedReservationPeople({
        contactAttends: false,
        seats: 2,
        invitees: [invitee("b", petr)],
      })
    ).toEqual(Option.none());
  });

  test("lists nothing for an office booked without a people list", () => {
    expect(
      getBookedReservationPeople({
        contactAttends: null,
        seats: 3,
        invitees: [],
      })
    ).toEqual(Option.none());
  });
});
