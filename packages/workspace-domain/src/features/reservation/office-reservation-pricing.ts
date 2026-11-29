import { Schema } from "effect";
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
