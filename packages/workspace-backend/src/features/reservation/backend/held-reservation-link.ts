import { Effect, Option } from "effect";

/**
 * How long the browser keeps the cookie an emailed link was exchanged for:
 * the longest browsers allow. The cookie alone stops counting a day after the
 * link was opened; after that the booking has to be running still.
 */
export const heldReservationLinkMaxAgeSeconds = 400 * 24 * 60 * 60;

/** Whether a cookie was set within the time a browser keeps it. */
export const isWithinHeldLinkLifetime = (
  issuedAtEpochMilliseconds: number,
  now: number
) => issuedAtEpochMilliseconds + heldReservationLinkMaxAgeSeconds * 1000 > now;

/**
 * What a link cookie older than a day counts for: always (the caller checks
 * the live booking itself), never, or, by default, while the booking runs.
 */
export type HeldReservationLink = "accept" | "refuse";

/**
 * What a visitor's link cookie opens to. For a day it stands on its own, as
 * the link does. Later it counts until the booking ends, so a page the
 * visitor was told to come back to still opens, and a booking that moves
 * takes them along.
 */
export const openHeldReservationLink = <A, E, R, BookingE, BookingR>(input: {
  readonly open: (options: {
    readonly held: boolean;
  }) => Effect.Effect<A, E, R>;
  readonly heldLink?: HeldReservationLink;
  readonly isBookingRunning: Effect.Effect<boolean, BookingE, BookingR>;
}) =>
  Effect.gen(function* () {
    const fresh = yield* input.open({ held: false }).pipe(Effect.option);
    if (Option.isSome(fresh) || input.heldLink === "refuse") return fresh;

    const held = yield* input.open({ held: true }).pipe(Effect.option);
    if (Option.isNone(held) || input.heldLink === "accept") return held;

    return (yield* input.isBookingRunning) ? held : Option.none<A>();
  });
