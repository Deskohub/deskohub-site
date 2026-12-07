import { Schema } from "effect";
import { workspaceSiteConstants } from "../../shared/utils/site-constants";
import {
  instantStringSchema,
  localDateTimeSchema,
  localDateTimeToTemporalInstantString,
} from "../../shared/utils/temporal";
import type { WorkspaceCoworkProductTier } from "../checkout/product-catalog";
import { type CoworkStay, isOvernightCoworkStay } from "./cowork-stay";
import {
  getOpenSpaceServiceDay,
  isOpenSpaceDayCutoffReached,
} from "./open-space-hours";
import type {
  ReservationInterval,
  ReservationIntervalInput,
} from "./reservation-interval-domain";

const decodeLocalDateTime = Schema.decodeUnknownSync(localDateTimeSchema);
const decodeInstant = Schema.decodeSync(instantStringSchema);

/**
 * Shared tier-aware cowork interval constructor used by availability,
 * assignment/hold creation, and recovery. Open Space uses the configured
 * service-day hours; every other tier spans
 * Prague midnight to the next midnight (DST-correct calendar day). An
 * overnight Open Space or Reserved Desk stay spans wall-clock noon on the arrival date to
 * noon on the next date; the stay is ignored for every other tier.
 */
export const getCoworkReservationIntervalInput = (
  tier: WorkspaceCoworkProductTier | undefined,
  date: string,
  stay?: CoworkStay
): ReservationIntervalInput => getCoworkLocalInterval(tier, date, stay);

/**
 * The canonical cowork interval already resolved to site instants, equal to
 * normalizing {@link getCoworkReservationIntervalInput}. Evaluating many
 * dates synchronously avoids per-date validation overhead.
 */
export const getCoworkReservationInterval = (
  tier: WorkspaceCoworkProductTier | undefined,
  date: string,
  stay?: CoworkStay
): ReservationInterval => {
  const { startsAt, endsAt } = getCoworkLocalInterval(tier, date, stay);
  const timeZone = workspaceSiteConstants.location.timeZone;

  return {
    startsAt: decodeInstant(
      localDateTimeToTemporalInstantString({ dateTime: startsAt, timeZone })
    ),
    endsAt: decodeInstant(
      localDateTimeToTemporalInstantString({ dateTime: endsAt, timeZone })
    ),
  };
};

const getCoworkLocalInterval = (
  tier: WorkspaceCoworkProductTier | undefined,
  date: string,
  stay: CoworkStay | undefined
) => {
  if (isOvernightCoworkStay(tier, stay)) {
    const changeover =
      workspaceSiteConstants.openingHours.overnightStayChangeover;
    return {
      startsAt: decodeLocalDateTime(`${date}T${changeover}`),
      endsAt: decodeLocalDateTime(
        `${Temporal.PlainDate.from(date).add({ days: 1 })}T${changeover}`
      ),
    };
  }

  if (tier === "open-space") {
    return getOpenSpaceServiceDay(Temporal.PlainDate.from(date));
  }

  return {
    startsAt: decodeLocalDateTime(`${date}T00:00`),
    endsAt: decodeLocalDateTime(
      `${Temporal.PlainDate.from(date).add({ days: 1 })}T00:00`
    ),
  };
};

/**
 * Same-day cutoff for Open Space: submission and final new payment
 * initiation fail at the configured closing time on the reserved Prague date.
 */
export const isCoworkOpenSpaceDayCutoffReached = (input: {
  readonly entryTier: WorkspaceCoworkProductTier;
  readonly date: string;
  readonly now?: Temporal.Instant;
}) =>
  input.entryTier === "open-space" &&
  isOpenSpaceDayCutoffReached(input.date, input.now);
