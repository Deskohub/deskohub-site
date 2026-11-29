import type { StoredMeetingRoomReservationDetails } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation";

import { Effect, Schema, SchemaGetter, SchemaIssue } from "effect";
import { workspaceMeetingRoomCatalog } from "@/features/checkout/product-catalog";
import { m } from "@/features/i18n";
import { getMeetingRoomEarlySetupField } from "@/features/reservation/meeting-room-early-setup";
import {
  getMeetingRoomReservationDuration,
  getMeetingRoomReservationDurationKey,
  isMeetingRoomWholeDayReservationDuration,
  type MeetingRoomReservationDuration,
  meetingRoomReservationDurationKeySchema,
  meetingRoomReservationDurationSchema,
} from "@/features/reservation/meeting-room-reservation-duration";
import {
  getMeetingRoomReservationInterval,
  getMeetingRoomStartDateTime,
} from "@/features/reservation/meeting-room-reservation-time";
import {
  defaultReservationBillingSelection,
  reservationBillingSelectionInputSchema,
} from "@/features/reservation/reservation-billing";
import { reservationCustomerSchema } from "@/features/reservation/reservation-contact";
import {
  getReservationIntervalNormalization,
  hasReservationIntervalEnded,
  reservationTimestampInputSchema,
  wholeHourReservationInstantSchema,
} from "@/features/reservation/reservation-interval";
import type { ReservationInterval } from "@/features/reservation/reservation-interval-domain";
import { meetingRoomReservationKind } from "@/features/reservation/reservation-kind";
import { workspaceSiteConstants } from "@/shared/utils/site-constants";
import {
  localDateTimeSchema,
  plainDateStringSchema,
} from "@/shared/utils/temporal";

const decodePlainDate = Schema.decodeUnknownSync(plainDateStringSchema);

/** A meeting-room order a customer submits, phone read in `defaultPhoneRegion`. */
export const meetingRoomReservationOrderInputSchema = (
  defaultPhoneRegion: string
) =>
  Schema.Struct({
    kind: Schema.Literal(meetingRoomReservationKind),
    ...reservationCustomerSchema(defaultPhoneRegion).fields,
    billing: reservationBillingSelectionInputSchema,
    duration: meetingRoomReservationDurationSchema,
    reservationDate: plainDateStringSchema,
    startsAt: reservationTimestampInputSchema,
    endsAt: reservationTimestampInputSchema,
    earlySetup: Schema.optionalKey(Schema.Boolean),
  });

import { normalizedMeetingRoomReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";

export { normalizedMeetingRoomReservationOrderSchema } from "@deskohub/workspace-domain/features/reservation/normalized-reservation-order";

export type MeetingRoomReservationOrderInput = ReturnType<
  typeof meetingRoomReservationOrderInputSchema
>["Type"];
export type NormalizedMeetingRoomReservationOrder =
  typeof normalizedMeetingRoomReservationOrderSchema.Type;

export {
  getMeetingRoomAdvertisedPriceReservation,
  getMeetingRoomReservationDetails,
  type MeetingRoomReservationDetails,
  meetingRoomAdvertisedPriceReservationSchema,
  meetingRoomReservationDetailsSchema,
} from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation-pricing";

export type MeetingRoomReservationProductInput = Pick<
  MeetingRoomReservationOrderInput,
  "kind" | "duration" | "earlySetup"
>;

export {
  type StoredMeetingRoomReservationDetails,
  storedMeetingRoomReservationDetailsSchema,
} from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation";

export const getStoredMeetingRoomReservationDetails = ({
  duration,
  earlySetup,
}: MeetingRoomReservationProductInput): StoredMeetingRoomReservationDetails => ({
  kind: meetingRoomReservationKind,
  duration,
  ...getMeetingRoomEarlySetupField({ earlySetup }),
});

const getMeetingRoomDurationMessage = (
  duration: MeetingRoomReservationDuration
) => {
  if (isMeetingRoomWholeDayReservationDuration(duration)) {
    return m.reservationMeetingRoomDurationWholeDay();
  }

  return m.reservationMeetingRoomDurationHours({ count: duration.amount });
};

const getMeetingRoomDurationValidationMessage = () =>
  m.reservationValidationMeetingRoomDuration({
    durations: workspaceMeetingRoomCatalog
      .map(({ duration }) => getMeetingRoomDurationMessage(duration))
      .join(", "),
  });

const intervalMatchesMeetingRoomReservationDuration = (
  reservation: MeetingRoomReservationOrderInput,
  interval: ReservationInterval
) => {
  const startDateTime = getMeetingRoomStartDateTime(
    Temporal.Instant.from(interval.startsAt)
  );
  const expectedInterval = getMeetingRoomReservationInterval(
    startDateTime,
    reservation.duration
  );

  return (
    expectedInterval !== null &&
    expectedInterval.startsAt === interval.startsAt &&
    expectedInterval.endsAt === interval.endsAt
  );
};

export const getMeetingRoomReservationIssues = Effect.fn(
  "getMeetingRoomReservationIssues"
)(function* (reservation: MeetingRoomReservationOrderInput) {
  const interval = yield* getReservationIntervalNormalization(reservation);
  if (!Schema.is(wholeHourReservationInstantSchema)(interval.startsAt)) {
    return [
      {
        path: ["startsAt"],
        issue: m.reservationValidationMeetingRoomStartWholeHour(),
      },
    ];
  }

  if (!intervalMatchesMeetingRoomReservationDuration(reservation, interval)) {
    return [
      {
        path: ["endsAt"],
        issue: getMeetingRoomDurationValidationMessage(),
      },
    ];
  }

  const intervalReservationDate = Temporal.Instant.from(interval.startsAt)
    .toZonedDateTimeISO(workspaceSiteConstants.location.timeZone)
    .toPlainDate()
    .toString();
  if (reservation.reservationDate !== intervalReservationDate) {
    return [
      {
        path: ["reservationDate"],
        issue: m.reservationValidationMeetingRoomStartInvalid(),
      },
    ];
  }

  if (hasReservationIntervalEnded(interval)) {
    return [
      {
        path: ["endsAt"],
        issue: m.reservationValidationMeetingRoomEnded(),
      },
    ];
  }

  return [];
});

const toMeetingRoomReservationSchemaIssue = (
  input: MeetingRoomReservationOrderInput,
  path: readonly PropertyKey[],
  message: string
) =>
  new SchemaIssue.Pointer(
    path,
    new SchemaIssue.InvalidValue({ message }, input)
  );

const validateMeetingRoomReservationOrder = Effect.fn(
  "validateMeetingRoomReservationOrder"
)(function* (reservation: MeetingRoomReservationOrderInput) {
  const issues = yield* getMeetingRoomReservationIssues(reservation).pipe(
    Effect.mapError((error) =>
      toMeetingRoomReservationSchemaIssue(
        reservation,
        [error.path],
        error.message
      )
    )
  );
  const issue = issues[0];

  if (issue) {
    return yield* Effect.fail(
      toMeetingRoomReservationSchemaIssue(reservation, issue.path, issue.issue)
    );
  }
});

export const normalizeMeetingRoomReservationOrder = (
  reservation: MeetingRoomReservationOrderInput
) =>
  getReservationIntervalNormalization(reservation).pipe(
    Effect.map((interval) =>
      normalizedMeetingRoomReservationOrderSchema.make({
        kind: meetingRoomReservationKind,
        duration: reservation.duration,
        reservationDate: reservation.reservationDate,
        name: reservation.name,
        email: reservation.email,
        phone: reservation.phone,
        billing: reservation.billing ?? defaultReservationBillingSelection,
        ...interval,
        ...getMeetingRoomEarlySetupField(reservation),
      })
    )
  );

const decodeMeetingRoomReservationOrder = Effect.fn(
  "decodeMeetingRoomReservationOrder"
)(function* (reservation: MeetingRoomReservationOrderInput) {
  yield* validateMeetingRoomReservationOrder(reservation);
  return yield* normalizeMeetingRoomReservationOrder(reservation).pipe(
    Effect.mapError((error) =>
      toMeetingRoomReservationSchemaIssue(
        reservation,
        [error.path],
        error.message
      )
    )
  );
});

/**
 * A meeting-room order a customer submits, normalized, phone read in
 * `defaultPhoneRegion`.
 */
export const meetingRoomReservationOrderSchema = (
  defaultPhoneRegion: string
) => {
  const inputSchema =
    meetingRoomReservationOrderInputSchema(defaultPhoneRegion);
  return inputSchema.pipe(
    Schema.decodeTo(normalizedMeetingRoomReservationOrderSchema, {
      decode: SchemaGetter.transformEffect(decodeMeetingRoomReservationOrder),
      encode: SchemaGetter.transform(Schema.decodeUnknownSync(inputSchema)),
    })
  );
};

export const meetingRoomStartDateTimeSchema = Schema.String.check(
  Schema.isNonEmpty({
    message: m.reservationValidationMeetingRoomStartRequired(),
  }),
  Schema.makeFilter((value) => value.endsWith(":00"), {
    message: m.reservationValidationMeetingRoomStartWholeHour(),
  }),
  Schema.makeFilter(
    (value) => value === "" || Schema.is(localDateTimeSchema)(value),
    { message: m.reservationValidationMeetingRoomStartRequired() }
  )
);

/** The meeting-room reservation form, phone read in `defaultPhoneRegion`. */
export const meetingRoomReservationSchema = (defaultPhoneRegion: string) =>
  Schema.Struct({
    ...reservationCustomerSchema(defaultPhoneRegion).fields,
    billing: reservationBillingSelectionInputSchema,
    startDateTime: meetingRoomStartDateTimeSchema,
    duration: meetingRoomReservationDurationKeySchema,
    earlySetup: Schema.Boolean,
    marketingConsent: Schema.Boolean,
  }).check(
    Schema.makeFilter((reservation) => {
      const interval = getMeetingRoomReservationInterval(
        reservation.startDateTime,
        getMeetingRoomReservationDuration(reservation.duration)
      );

      return (
        interval !== null || {
          path: ["startDateTime"],
          issue: m.reservationValidationMeetingRoomStartInvalid(),
        }
      );
    }),
    Schema.makeFilter((reservation) => {
      const interval = getMeetingRoomReservationInterval(
        reservation.startDateTime,
        getMeetingRoomReservationDuration(reservation.duration)
      );

      return (
        interval === null ||
        !hasReservationIntervalEnded(interval) || {
          path: ["startDateTime"],
          issue: m.reservationValidationMeetingRoomEnded(),
        }
      );
    })
  );

export type MeetingRoomReservationInput = ReturnType<
  typeof meetingRoomReservationSchema
>["Encoded"];
export type MeetingRoomReservationData = ReturnType<
  typeof meetingRoomReservationSchema
>["Type"];

export const meetingRoomReservationDefaultValues: MeetingRoomReservationInput =
  {
    startDateTime: "",
    duration: "hour:1",
    earlySetup: false,
    name: "",
    email: "",
    phone: "",
    billing: defaultReservationBillingSelection,
    marketingConsent: false,
  };

export const getMeetingRoomReservationDefaultValues = (
  reservation: NormalizedMeetingRoomReservationOrder
): MeetingRoomReservationInput | undefined => {
  if (hasReservationIntervalEnded(reservation)) {
    return undefined;
  }

  const startDateTime = getMeetingRoomStartDateTime(
    Temporal.Instant.from(reservation.startsAt)
  );

  return {
    startDateTime,
    duration: getMeetingRoomReservationDurationKey(reservation.duration),
    earlySetup: reservation.earlySetup === true,
    name: reservation.name,
    email: reservation.email,
    phone: reservation.phone,
    billing: reservation.billing,
    marketingConsent: false,
  };
};

export const getMeetingRoomReservationOrder = (
  reservation: MeetingRoomReservationData
): NormalizedMeetingRoomReservationOrder => {
  const duration = getMeetingRoomReservationDuration(reservation.duration);
  const interval = getMeetingRoomReservationInterval(
    reservation.startDateTime,
    duration
  );
  if (!interval) {
    throw new Error("Validated meeting-room reservation has no interval.");
  }

  return normalizedMeetingRoomReservationOrderSchema.make({
    kind: meetingRoomReservationKind,
    duration,
    reservationDate: decodePlainDate(
      Temporal.PlainDateTime.from(reservation.startDateTime)
        .toPlainDate()
        .toString()
    ),
    ...interval,
    ...getMeetingRoomEarlySetupField(reservation),
    name: reservation.name,
    email: reservation.email,
    phone: reservation.phone,
    billing: reservation.billing,
  });
};
