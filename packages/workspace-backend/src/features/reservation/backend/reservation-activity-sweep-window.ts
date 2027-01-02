import { emailAutomationTickMinutes } from "@deskohub/workspace-admin-api";
import { automationTickAtOrBefore } from "@deskohub/workspace-domain/features/email-campaigns/automation/automation-ticks";
import type { CustomerEventSweepSource } from "@deskohub/workspace-domain/shared/backend/customer-events/customer-event";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { floorToWholeHour } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Option } from "effect";

/** A sweep window `(startsAt, endsAt]` of reservation activity. */
export type ReservationActivityWindow = {
  readonly startsAt: Temporal.Instant;
  readonly endsAt: Temporal.Instant;
};

/** One Dotypos page of a sweep source's open window. */
export type ReservationActivityPage = {
  readonly source: CustomerEventSweepSource;
  readonly window: ReservationActivityWindow;
  readonly page: number;
};

/** Re-sweeps the end of the previous window, so rows written late still land. */
const windowOverlap = { minutes: 2 } as const;
/** Bounds one window, so catch-up after an outage pages in steps. */
const longestWindow = { hours: 6 } as const;
/** How far back the hourly reconcile re-pages. */
const reconcileLookback = { hours: 24 } as const;
/** A closed window chains to the next one at once when the sweep lags more. */
const chainingLag = { minutes: 1 } as const;

const earlierOf = (left: Temporal.Instant, right: Temporal.Instant) =>
  Temporal.Instant.compare(left, right) <= 0 ? left : right;

const workspaceHourStart = (at: Temporal.Instant) =>
  floorToWholeHour(
    at.toZonedDateTimeISO(workspaceSiteConstants.location.timeZone)
  ).toInstant();

/** First intake tick or local hour not covered by this cursor. */
export const nextActivityCheck = (
  source: CustomerEventSweepSource,
  sweptUntil: Temporal.Instant,
  acceptingSince: Temporal.Instant
) => {
  const afterCursor =
    source === "reservation-activity"
      ? automationTickAtOrBefore(sweptUntil).add({
          minutes: emailAutomationTickMinutes,
        })
      : workspaceHourStart(sweptUntil).add({ hours: 1 });
  return Temporal.Instant.compare(acceptingSince, afterCursor) > 0
    ? acceptingSince
    : afterCursor;
};

/**
 * Window bounds are whole milliseconds, so they survive storage and an ISO
 * work-unit subject unchanged and compare equal in the cursor CAS.
 */
const toWindowBound = (value: Temporal.Instant) =>
  value.round({ smallestUnit: "millisecond", roundingMode: "trunc" });

const storedWindow = (
  startsAt: Temporal.Instant,
  endsAt: Temporal.Instant
): ReservationActivityWindow => ({
  startsAt: toWindowBound(startsAt),
  endsAt: toWindowBound(endsAt),
});

/**
 * The window a source with no open window should page at `at`, if any.
 *
 * `reservation-activity` follows the clock from `sweptUntil`, at most six
 * hours at a time. `reservation-activity-reconcile` re-pages the last 24
 * hours once per Workspace-local hour: its `sweptUntil` is the instant its
 * last window opened, so it is due again on the first run of a later hour.
 */
export const dueReservationActivityWindow = (
  source: CustomerEventSweepSource,
  sweptUntil: Temporal.Instant,
  at: Temporal.Instant
): Option.Option<ReservationActivityWindow> => {
  switch (source) {
    case "reservation-activity": {
      const window = storedWindow(
        sweptUntil.subtract(windowOverlap),
        earlierOf(at, sweptUntil.add(longestWindow))
      );
      return Temporal.Instant.compare(sweptUntil, window.endsAt) < 0
        ? Option.some(window)
        : Option.none();
    }
    case "reservation-activity-reconcile": {
      const currentHour = workspaceHourStart(at);
      if (Temporal.Instant.compare(sweptUntil, currentHour) >= 0)
        return Option.none();
      // The union of missed hourly windows is one continuous range. Keep
      // the oldest edge even across the repeated Prague hour in autumn.
      const firstMissed = workspaceHourStart(sweptUntil).add({ hours: 1 });
      const oldest = at.subtract(longestWindow);
      const bounded =
        Temporal.Instant.compare(firstMissed, oldest) < 0
          ? oldest
          : firstMissed;
      return Option.some(storedWindow(bounded.subtract(reconcileLookback), at));
    }
  }
};

/**
 * The window to open as soon as `closed` is fully paged: only the clock
 * sweep chains, and only while it lags `at` by more than a minute.
 */
export const chainedReservationActivityWindow = (
  source: CustomerEventSweepSource,
  closed: ReservationActivityWindow,
  at: Temporal.Instant
): Option.Option<ReservationActivityWindow> =>
  source === "reservation-activity" &&
  Temporal.Instant.compare(closed.endsAt.add(chainingLag), at) < 0
    ? dueReservationActivityWindow(source, closed.endsAt, at)
    : Option.none();
