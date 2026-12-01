import { Schema } from "effect";
import {
  type WorkspaceOpeningHours,
  workspaceSiteConstants,
} from "../../shared/utils/site-constants";
import {
  localDateTimeSchema,
  localDateTimeToInstant,
} from "../../shared/utils/temporal";
import type { WorkspaceCoworkProductTier } from "../checkout/product-catalog";
import { getWorkspaceDate } from "./reservation-date";

type OpenSpaceHours = Pick<WorkspaceOpeningHours, "openSpaceUsableUntil">;
const configuredHours: WorkspaceOpeningHours =
  workspaceSiteConstants.openingHours;
const decodeLocalDateTime = Schema.decodeUnknownSync(localDateTimeSchema);

/** Prague-local bounds of an Open Space service date, with an exclusive end. */
export const getOpenSpaceServiceDay = (
  serviceDate: Temporal.PlainDate,
  { openSpaceUsableUntil }: OpenSpaceHours = configuredHours
) => ({
  startsAt: decodeLocalDateTime(`${serviceDate}T00:00`),
  endsAt: decodeLocalDateTime(
    openSpaceUsableUntil == null
      ? `${serviceDate.add({ days: 1 })}T00:00`
      : `${serviceDate}T${openSpaceUsableUntil}`
  ),
});

export const isOpenSpaceDayCutoffReached = (
  serviceDate: string,
  now: Temporal.Instant = Temporal.Now.instant(),
  hours: OpenSpaceHours = configuredHours
) => {
  if (hours.openSpaceUsableUntil == null) return false;

  const today = getWorkspaceDate(now);
  if (serviceDate !== today.toString()) return false;

  const cutoff = localDateTimeToInstant({
    dateTime: getOpenSpaceServiceDay(today, hours).endsAt,
    timeZone: workspaceSiteConstants.location.timeZone,
  });
  return Temporal.Instant.compare(now, cutoff) >= 0;
};

/**
 * The Prague `HH:mm` a cowork tier's day stay ends at, when it ends before
 * the next midnight. An empty result is a whole Prague calendar day (24/7).
 */
export const getCoworkDayHours = (
  tier: WorkspaceCoworkProductTier,
  { openSpaceUsableUntil }: OpenSpaceHours = configuredHours
): { readonly endsAt?: string } =>
  tier === "open-space" && openSpaceUsableUntil != null
    ? { endsAt: openSpaceUsableUntil }
    : {};

/** The end Open Space bookings had before Open Space became 24/7. */
const legacyOpenSpaceHours: OpenSpaceHours = { openSpaceUsableUntil: "17:00" };

const toSiteInstant = (dateTime: string) =>
  localDateTimeToInstant({
    dateTime,
    timeZone: workspaceSiteConstants.location.timeZone,
  });

/**
 * Whether a booked interval holds the `expected` Open Space day: exactly, or
 * as the 00:00-17:00 day booked before Open Space became 24/7 when `expected`
 * is that date's current Open Space day.
 */
export const holdsOpenSpaceDay = (
  expected: {
    readonly startsAt: Temporal.Instant;
    readonly endsAt: Temporal.Instant;
  },
  booked: {
    readonly startsAt: Temporal.Instant;
    readonly endsAt: Temporal.Instant;
  }
) => {
  if (
    booked.startsAt.equals(expected.startsAt) &&
    booked.endsAt.equals(expected.endsAt)
  ) {
    return true;
  }
  const serviceDate = getWorkspaceDate(expected.startsAt);
  const current = getOpenSpaceServiceDay(serviceDate);
  const legacy = getOpenSpaceServiceDay(serviceDate, legacyOpenSpaceHours);
  return (
    expected.startsAt.equals(toSiteInstant(current.startsAt)) &&
    expected.endsAt.equals(toSiteInstant(current.endsAt)) &&
    booked.startsAt.equals(toSiteInstant(legacy.startsAt)) &&
    booked.endsAt.equals(toSiteInstant(legacy.endsAt))
  );
};
