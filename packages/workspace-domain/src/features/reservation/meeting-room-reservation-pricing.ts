import { Schema } from "effect";
import {
  instantStringSchema,
  plainDateStringSchema,
} from "../../shared/utils/temporal";
import { getMeetingRoomEarlySetupField } from "./meeting-room-early-setup";
import { meetingRoomReservationDurationSchema } from "./meeting-room-reservation-duration";
import { getMeetingRoomLastServiceDate } from "./meeting-room-reservation-time";
import type { normalizedMeetingRoomReservationOrderSchema } from "./normalized-reservation-order";
import { meetingRoomReservationKind } from "./reservation-kind";

type NormalizedMeetingRoomReservationOrder =
  typeof normalizedMeetingRoomReservationOrderSchema.Type;

export const meetingRoomReservationDetailsSchema = Schema.Struct({
  kind: Schema.Literal(meetingRoomReservationKind),
  duration: meetingRoomReservationDurationSchema,
  reservationDate: plainDateStringSchema,
  startsAt: instantStringSchema,
  endsAt: instantStringSchema,
  /** The customer comes 15 minutes before `startsAt` to set up. */
  earlySetup: Schema.optionalKey(Schema.Boolean),
}).annotate({
  identifier: "MeetingRoomReservationDetails",
  description:
    "PII-free meeting-room reservation projection for external consumers.",
});

export type MeetingRoomReservationDetails =
  typeof meetingRoomReservationDetailsSchema.Type;

export const getMeetingRoomReservationDetails = (
  reservation: NormalizedMeetingRoomReservationOrder
): MeetingRoomReservationDetails =>
  meetingRoomReservationDetailsSchema.make({
    kind: meetingRoomReservationKind,
    duration: reservation.duration,
    reservationDate: reservation.reservationDate,
    startsAt: reservation.startsAt,
    endsAt: reservation.endsAt,
    ...getMeetingRoomEarlySetupField(reservation),
  });

const meetingRoomReservationPricingInputSchema = Schema.Struct({
  kind: Schema.Literal(meetingRoomReservationKind),
  duration: meetingRoomReservationDurationSchema,
  reservationDate: plainDateStringSchema,
  /** Last Prague date the booking occupies; calendar sales depend on it. */
  lastServiceDate: plainDateStringSchema,
})
  .check(
    Schema.makeFilter(
      ({ lastServiceDate, reservationDate }) =>
        Temporal.PlainDate.compare(lastServiceDate, reservationDate) >= 0 &&
        Temporal.PlainDate.compare(
          lastServiceDate,
          Temporal.PlainDate.from(reservationDate).add({ days: 1 })
        ) <= 0
    )
  )
  .annotate({
    identifier: "MeetingRoomReservationPricingInput",
    description:
      "The complete set of inputs that can affect meeting-room price.",
  });

export type MeetingRoomReservationPricingInput =
  typeof meetingRoomReservationPricingInputSchema.Type;

export const meetingRoomAdvertisedPriceReservationSchema = Schema.Struct({
  kind: Schema.Literal(meetingRoomReservationKind),
  details: meetingRoomReservationPricingInputSchema,
}).annotate({
  identifier: "MeetingRoomAdvertisedPriceReservation",
  description:
    "PII-free normalized meeting-room reservation inputs whose price is advertised.",
});

export type MeetingRoomAdvertisedPriceReservation =
  typeof meetingRoomAdvertisedPriceReservationSchema.Type;

export const meetingRoomAdvertisedPriceReservationEquals = Schema.toEquivalence(
  meetingRoomAdvertisedPriceReservationSchema
);

export const getMeetingRoomAdvertisedPriceReservation = (
  reservation: NormalizedMeetingRoomReservationOrder
): MeetingRoomAdvertisedPriceReservation =>
  meetingRoomAdvertisedPriceReservationSchema.make({
    kind: meetingRoomReservationKind,
    details: {
      kind: meetingRoomReservationKind,
      duration: reservation.duration,
      reservationDate: reservation.reservationDate,
      lastServiceDate: getMeetingRoomLastServiceDate(reservation),
    },
  });
