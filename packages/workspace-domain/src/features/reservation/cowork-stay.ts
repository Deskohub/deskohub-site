import { Schema } from "effect";
import { workspaceSiteConstants } from "../../shared/utils/site-constants";
import type { WorkspaceCoworkProductTier } from "../checkout/product-catalog";
import {
  isOvernightStayInterval,
  type ReservationInterval,
} from "./reservation-interval-domain";

/**
 * How long a cowork reservation holds its desk from the arrival date:
 * `day` is the arrival date's Prague service day, `overnight` runs from the
 * overnight changeover time (noon) on the arrival date to the same wall-clock
 * time on the next date. Open Space and Reserved Desk offer an overnight
 * stay; every other cowork tier is a day stay.
 *
 * The stay exists only on booking input and orders. A booked reservation's
 * stay is never stored; read it from its Dotypos bounds with
 * {@link getBookedCoworkStay}.
 */
const coworkStays = ["day", "overnight"] as const;

export const coworkStaySchema = Schema.Literals(coworkStays);

export type CoworkStay = typeof coworkStaySchema.Type;

/** A booking without a stay books a day stay. */
const defaultCoworkStay = "day" satisfies CoworkStay;

/** The cowork tiers that offer an overnight stay. */
export const overnightCoworkStayTiers = [
  "open-space",
  "reserved-desk",
] as const satisfies readonly WorkspaceCoworkProductTier[];

type OvernightCoworkStayTier = (typeof overnightCoworkStayTiers)[number];

/** Whether a cowork tier offers an overnight stay. */
export const canCoworkTierHaveOvernightStay = (
  tier: WorkspaceCoworkProductTier | undefined
): tier is OvernightCoworkStayTier =>
  overnightCoworkStayTiers.some((overnightTier) => overnightTier === tier);

/** Whether a tier and stay select an overnight stay's noon-to-noon interval. */
export const isOvernightCoworkStay = (
  tier: WorkspaceCoworkProductTier | undefined,
  stay: CoworkStay | undefined
) => canCoworkTierHaveOvernightStay(tier) && stay === "overnight";

/**
 * The stay of a booked cowork reservation, derived from its provider bounds:
 * an Open Space or Reserved Desk reservation from the changeover time on one Prague date to
 * the changeover time on the next is overnight; anything else is a day stay.
 */
export const getBookedCoworkStay = (reservation: {
  readonly tier: WorkspaceCoworkProductTier;
  readonly interval: {
    readonly startsAt: ReservationInterval["startsAt"] | Temporal.Instant;
    readonly endsAt: ReservationInterval["endsAt"] | Temporal.Instant;
  };
}): CoworkStay =>
  canCoworkTierHaveOvernightStay(reservation.tier) &&
  isOvernightStayInterval(reservation.interval)
    ? "overnight"
    : defaultCoworkStay;

/**
 * The Prague wall-clock times an overnight stay starts on its arrival date
 * and ends on the next date, as `HH:mm`.
 */
export const getOvernightStayTimes = () => {
  const changeover =
    workspaceSiteConstants.openingHours.overnightStayChangeover;
  return { startTime: changeover, endTime: changeover } as const;
};
