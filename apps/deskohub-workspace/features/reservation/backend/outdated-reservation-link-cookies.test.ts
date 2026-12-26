import { describe, expect, test } from "bun:test";
import { findOutdatedReservationLinkCookies } from "./outdated-reservation-link-cookies";

const access = "__Host-deskohub-reservation-access-";
const invitation = "__Host-deskohub-reservation-invitation-";
const linkCookie = (name: string, issuedAtEpochMilliseconds: number) => ({
  name,
  value: `${Buffer.from(JSON.stringify({ issuedAtEpochMilliseconds })).toString("base64url")}.signature`,
});

describe("findOutdatedReservationLinkCookies", () => {
  test("makes room for the new cookie by dropping the oldest links", () => {
    const cookies = Array.from({ length: 12 }, (_, index) =>
      linkCookie(`${index % 2 ? access : invitation}${index}`, 1000 + index)
    );

    expect(
      findOutdatedReservationLinkCookies(cookies, `${access}new`).toSorted()
    ).toEqual([`${access}1`, `${invitation}0`, `${invitation}2`].toSorted());
  });

  test("drops an unreadable link first and leaves other cookies alone", () => {
    const cookies = [
      { name: `${access}unreadable`, value: "not-claims" },
      { name: "__Host-session", value: "other" },
      ...Array.from({ length: 9 }, (_, index) =>
        linkCookie(`${access}${index}`, 1000 + index)
      ),
    ];

    expect(findOutdatedReservationLinkCookies(cookies, `${access}new`)).toEqual(
      [`${access}unreadable`]
    );
    expect(findOutdatedReservationLinkCookies(cookies, `${access}0`)).toEqual(
      []
    );
  });
});
