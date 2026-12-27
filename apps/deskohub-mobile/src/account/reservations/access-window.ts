import type { CustomerReservationAccess } from "@deskohub/workspace-customer-api";
import { Data, DateTime, type Duration, Option } from "effect";
import { parseInstant } from "../../i18n/date-time-format";

/** When the door lock accepts an order's PIN. */
export interface AccessWindow {
  readonly startsAt: DateTime.Utc;
  readonly endsAt: DateTime.Utc;
}

/** The lock's window of an access answer; none when a time is unreadable. */
export const accessWindowOf = (
  access: Pick<CustomerReservationAccess, "accessStartsAt" | "accessEndsAt">
): Option.Option<AccessWindow> =>
  Option.all({
    startsAt: parseInstant(access.accessStartsAt),
    endsAt: parseInstant(access.accessEndsAt),
  });

/** Where a moment falls in the lock's window, with the time left to wait. */
export type AccessWindowState = Data.TaggedEnum<{
  /** The lock doesn't accept the PIN yet. */
  Upcoming: { readonly startsIn: Duration.Duration };
  /** The lock accepts the PIN. */
  Open: { readonly remaining: Duration.Duration };
  /** The lock no longer accepts the PIN. */
  Ended: Record<never, never>;
}>;

export const AccessWindowState = Data.taggedEnum<AccessWindowState>();

/**
 * The window's state at `now`. The window includes its start and excludes
 * its end: the PIN works from `start` and stops working at `end`.
 */
export const accessWindowState = (
  now: DateTime.Utc,
  start: DateTime.Utc,
  end: DateTime.Utc
): AccessWindowState => {
  if (DateTime.isLessThan(now, start)) {
    return AccessWindowState.Upcoming({
      startsIn: DateTime.distance(now, start),
    });
  }
  if (DateTime.isLessThan(now, end)) {
    return AccessWindowState.Open({ remaining: DateTime.distance(now, end) });
  }
  return AccessWindowState.Ended();
};
