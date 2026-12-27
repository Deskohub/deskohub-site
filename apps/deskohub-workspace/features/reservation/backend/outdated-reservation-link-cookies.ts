import { Option, Schema } from "effect";
import { reservationAccessCookieNamePrefix } from "./reservation-access-cookie";
import { reservationInvitationCookieNamePrefix } from "./reservation-invitation-capability";

/** Reservations a browser stays signed in to through their emailed links. */
const heldReservationLinkLimit = 10;

const decodeIssuedAt = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({ issuedAtEpochMilliseconds: Schema.Int })
  )
);

/** When a cookie was set, by its unverified claims; 0 when they don't read. */
const readIssuedAt = (value: string) =>
  Option.match(
    decodeIssuedAt(
      Buffer.from(value.split(".", 1)[0] ?? "", "base64url").toString("utf8")
    ),
    {
      onNone: () => 0,
      onSome: (claims) => claims.issuedAtEpochMilliseconds,
    }
  );

/**
 * The link cookies to remove when a browser gets `newCookieName`: all but the
 * newest. They last for months, and every request sends them all.
 */
export const findOutdatedReservationLinkCookies = (
  cookies: ReadonlyArray<{ readonly name: string; readonly value: string }>,
  newCookieName: string
): readonly string[] =>
  cookies
    .filter(
      ({ name }) =>
        name !== newCookieName &&
        (name.startsWith(reservationAccessCookieNamePrefix) ||
          name.startsWith(reservationInvitationCookieNamePrefix))
    )
    .map(({ name, value }) => ({ name, issuedAt: readIssuedAt(value) }))
    .sort((left, right) => right.issuedAt - left.issuedAt)
    .slice(heldReservationLinkLimit - 1)
    .map(({ name }) => name);
