import { Schema } from "effect";
import { workspaceSiteConstants } from "../../shared/utils/site-constants";
import type { normalizedOfficeReservationOrderSchema } from "./normalized-reservation-order";
import {
  getOfficeReservationIntervalInput,
  getOfficeReservationMaximumEndsOn,
  getWorkspaceOfficeProductIdentity,
  makeOfficeReservationDetailsSchema,
  type workspaceOfficeProductIdentitySchema,
} from "./office-reservation";
import { getCurrentWorkspaceDate } from "./reservation-date";
import { officeReservationKind } from "./reservation-kind";

type NormalizedOfficeReservationOrder =
  typeof normalizedOfficeReservationOrderSchema.Type;
type WorkspaceOfficeProductIdentity =
  typeof workspaceOfficeProductIdentitySchema.Type;
export const officeReservationDetailsSchema =
  makeOfficeReservationDetailsSchema();
const millisecondsPerHour = 60 * 60 * 1000;

export const officeReservationMaximumDurationHours = 672;

/**
 * The longest office reservation in whole days. The hour the clocks go back
 * in autumn makes a stay that includes it one day shorter.
 */
export const officeReservationMaximumDays = {
  usual: Math.floor(officeReservationMaximumDurationHours / 24),
  whenClocksGoBack: Math.floor(
    (officeReservationMaximumDurationHours - 1) / 24
  ),
} as const;

export type OfficeReservationDetails =
  typeof officeReservationDetailsSchema.Type;

export type OfficeReservationPricingInput = OfficeReservationDetails;

export const officeAdvertisedPriceReservationSchema = Schema.Struct({
  kind: Schema.Literal(officeReservationKind),
  details: officeReservationDetailsSchema,
})
  .check(
    Schema.makeFilter(({ details }) =>
      isOfficeReservationWithinBookingHorizon(details)
    ),
    Schema.makeFilter(({ details }) =>
      isOfficeReservationWithinMaximumDuration(details)
    )
  )
  .annotate({
    identifier: "OfficeAdvertisedPriceReservation",
    description:
      "PII-free normalized office reservation inputs whose price is advertised.",
  });

export type OfficeAdvertisedPriceReservation =
  typeof officeAdvertisedPriceReservationSchema.Type;

export const officeAdvertisedPriceReservationEquals = Schema.toEquivalence(
  officeAdvertisedPriceReservationSchema
);

export const getOfficeReservationDetails = (
  reservation: Pick<
    NormalizedOfficeReservationOrder,
    "kind" | "startsOn" | "endsOn" | "seats"
  >
): OfficeReservationDetails =>
  officeReservationDetailsSchema.make({
    kind: officeReservationKind,
    startsOn: reservation.startsOn,
    endsOn: reservation.endsOn,
    seats: reservation.seats,
  });

export const getOfficeAdvertisedPriceReservation = (
  reservation: Pick<
    NormalizedOfficeReservationOrder,
    "startsOn" | "endsOn" | "seats"
  >
): OfficeAdvertisedPriceReservation => ({
  kind: officeReservationKind,
  details: getOfficeReservationDetails({
    kind: officeReservationKind,
    ...reservation,
  }),
});

export const getOfficeReservationDayCount = (reservation: {
  readonly startsOn: string;
  readonly endsOn: string;
}) =>
  Temporal.PlainDate.from(reservation.startsOn).until(
    Temporal.PlainDate.from(reservation.endsOn),
    { largestUnit: "day" }
  ).days + 1;

export const isOfficeReservationWithinBookingHorizon = (
  reservation: { readonly endsOn: string },
  today = getCurrentWorkspaceDate()
) =>
  Temporal.PlainDate.compare(
    Temporal.PlainDate.from(reservation.endsOn),
    getOfficeReservationMaximumEndsOn(today)
  ) <= 0;

export const isOfficeReservationWithinMaximumDuration = (reservation: {
  readonly startsOn: string;
  readonly endsOn: string;
}) => {
  const interval = getOfficeReservationIntervalInput(reservation);
  const elapsedHours =
    (Temporal.Instant.from(interval.endsAt).epochMilliseconds -
      Temporal.Instant.from(interval.startsAt).epochMilliseconds) /
    millisecondsPerHour;

  return elapsedHours <= officeReservationMaximumDurationHours;
};

export const getOfficeReservationProductIdentity = (
  reservation: Pick<OfficeReservationDetails, "startsOn" | "endsOn" | "seats">
): WorkspaceOfficeProductIdentity =>
  getWorkspaceOfficeProductIdentity({
    seats: reservation.seats,
    dayCount: getOfficeReservationDayCount(reservation),
  });

/**
 * The day count and seats that repeat a booked office interval, or null when
 * the interval is not a whole number of workspace calendar days.
 */
export const getOfficeReservationSelection = (reservation: {
  readonly startsAt: Temporal.Instant;
  readonly endsAt: Temporal.Instant;
  readonly seats: number;
}): { readonly dayCount: number; readonly seats: number } | null => {
  const startsAt = reservation.startsAt.toZonedDateTimeISO(
    workspaceSiteConstants.location.timeZone
  );
  const endsAt = reservation.endsAt.toZonedDateTimeISO(
    workspaceSiteConstants.location.timeZone
  );
  if (
    !startsAt.equals(startsAt.startOfDay()) ||
    !endsAt.equals(endsAt.startOfDay())
  ) {
    return null;
  }

  const dayCount = getOfficeReservationDayCount({
    startsOn: startsAt.toPlainDate().toString(),
    endsOn: endsAt.toPlainDate().subtract({ days: 1 }).toString(),
  });
  if (
    dayCount < 1 ||
    !Number.isInteger(reservation.seats) ||
    reservation.seats < 1
  ) {
    return null;
  }

  return { dayCount, seats: reservation.seats };
};
