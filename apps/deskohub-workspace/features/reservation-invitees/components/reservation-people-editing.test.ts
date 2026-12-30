import { describe, expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Result } from "effect";
import {
  addReservationInvitee,
  canRemoveReservationPerson,
  initialReservationPeople,
  removeReservationContact,
  removeReservationInvitee,
  restoreReservationContact,
} from "./reservation-people-editing";

const contactEmail = testEmailAddress("office-editing-contact");
const jana = testEmailAddress("office-editing-jana");
const petr = testEmailAddress("office-editing-petr");

describe("initialReservationPeople", () => {
  test("starts with only the contact coming", () => {
    expect(initialReservationPeople).toEqual({
      contactAttends: true,
      invitees: [],
    });
  });
});

describe("addReservationInvitee", () => {
  test("appends the trimmed, lower-cased address in added order", () => {
    const withJana = Result.getOrThrow(
      addReservationInvitee(
        initialReservationPeople,
        ` ${jana.toUpperCase()} `,
        {
          seatCapacity: 6,
        }
      )
    );
    const withPetr = Result.getOrThrow(
      addReservationInvitee(withJana, petr, { seatCapacity: 6 })
    );

    expect(withPetr).toEqual({ contactAttends: true, invitees: [jana, petr] });
  });

  test("rejects an address that isn't a full email address", () => {
    expect(
      addReservationInvitee(initialReservationPeople, "petr.svoboda@", {
        seatCapacity: 6,
      })
    ).toEqual(Result.fail("invalid"));
  });

  test("rejects an address already on the list, whatever its case", () => {
    const people = { contactAttends: true, invitees: [jana] };

    expect(
      addReservationInvitee(people, jana.toUpperCase(), { seatCapacity: 6 })
    ).toEqual(Result.fail("duplicate"));
  });

  test("rejects the contact's own address once it is known", () => {
    expect(
      addReservationInvitee(initialReservationPeople, contactEmail, {
        seatCapacity: 6,
        contactEmail,
      })
    ).toEqual(Result.fail("contact"));
  });

  test("rejects anyone once every seat is taken", () => {
    const people = { contactAttends: true, invitees: [jana] };

    expect(addReservationInvitee(people, petr, { seatCapacity: 2 })).toEqual(
      Result.fail("full")
    );
  });
});

describe("removing people", () => {
  test("removes an invitee by address and keeps the others in order", () => {
    const people = { contactAttends: true, invitees: [jana, petr] };

    expect(removeReservationInvitee(people, jana)).toEqual({
      contactAttends: true,
      invitees: [petr],
    });
  });

  test("removes the contact and adds them back", () => {
    const people = { contactAttends: true, invitees: [jana] };
    const withoutContact = removeReservationContact(people);

    expect(withoutContact).toEqual({ contactAttends: false, invitees: [jana] });
    expect(restoreReservationContact(withoutContact)).toEqual(people);
  });

  test("keeps at least one person coming", () => {
    expect(canRemoveReservationPerson(initialReservationPeople)).toBe(false);
    expect(
      canRemoveReservationPerson({ contactAttends: false, invitees: [jana] })
    ).toBe(false);
    expect(
      canRemoveReservationPerson({ contactAttends: true, invitees: [jana] })
    ).toBe(true);
  });
});
