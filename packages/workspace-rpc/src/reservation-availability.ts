import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext } from "./caller";

const date = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const time = Schema.String.check(Schema.isPattern(/^\d{2}:\d{2}$/));
const limitationFields = {
  date,
  sourceEventId: Schema.NonEmptyString,
  summary: Schema.optionalKey(Schema.String),
};
const CalendarLimitation = Schema.Union([
  Schema.TaggedStruct("FullyOccupied", limitationFields),
  Schema.TaggedStruct("PartiallyOccupied", {
    ...limitationFields,
    startsAt: time,
    endsAt: time,
  }),
]);

const Table = Schema.Struct({
  id: Schema.NonEmptyString,
  _branchId: Schema.optionalKey(Schema.NonEmptyString),
  _cloudId: Schema.NonEmptyString,
  _sellerId: Schema.optionalKey(Schema.NullOr(Schema.NonEmptyString)),
  _tableGroupId: Schema.optionalKey(Schema.NonEmptyString),
  name: Schema.String,
  seats: Schema.optionalKey(Schema.String),
  display: Schema.optionalKey(Schema.Boolean),
  enabled: Schema.optionalKey(Schema.Boolean),
  locationName: Schema.optionalKey(Schema.String),
  positionX: Schema.optionalKey(Schema.String),
  positionY: Schema.optionalKey(Schema.String),
  rotation: Schema.optionalKey(Schema.String),
  type: Schema.optionalKey(
    Schema.Literals([
      "SQUARE",
      "SQUARE6",
      "CIRCLE2",
      "CIRCLE4",
      "DELIVERY",
      "CHAIR_SINGLE",
      "ROUND",
      "DOOR",
      "GENERIC",
      "CAR1",
      "CAR2",
    ])
  ),
  tags: Schema.optionalKey(Schema.Array(Schema.String)),
  versionDate: Schema.optionalKey(Schema.String),
});

const instant = Schema.String.check(
  Schema.makeFilter((value) => Number.isFinite(Date.parse(value)))
);

const ActiveReservation = Schema.Struct({
  id: Schema.NonEmptyString,
  status: Schema.Literals(["NEW", "CONFIRMED", "CANCELLED"]),
  _tableId: Schema.optionalKey(Schema.NonEmptyString),
  startDate: instant,
  endDate: instant,
  seats: Schema.String,
  unlimitedPassDay: Schema.optionalKey(Schema.Literal(true)),
  openSpaceMoveReplacement: Schema.optionalKey(Schema.Literal(true)),
});

export class ReservationAvailabilityUnavailable extends Schema.TaggedError<ReservationAvailabilityUnavailable>()(
  "ReservationAvailabilityUnavailable",
  {}
) {}

const coworkTier = Schema.Literals([
  "basic",
  "plus",
  "profi",
  "open-space",
  "reserved-desk",
]);
const monitor = Schema.Literals(["2x27-qhd", "2x32-qhd", "2x27-4k", "2x32-4k"]);
const plainDate = date.pipe(Schema.brand("PlainDate"));
const localTime = time.pipe(Schema.brand("LocalTime"));
const localDateTime = Schema.String.check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/)
).pipe(Schema.brand("LocalDateTime"));
const instantString = instant.pipe(Schema.brand("Instant"));
const timestamp = Schema.String.pipe(
  Schema.decodeTo(Schema.Union([localDateTime, instantString]))
);
const duration = Schema.Literals(["hour:1", "hour:4", "day:1"]);
const interval = {
  startsAt: Schema.optional(timestamp),
  endsAt: Schema.optional(timestamp),
};
const range = { from: date, to: date };
const seats = Schema.Int.check(Schema.isGreaterThan(0));

const reservationAvailabilityQuerySchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("cowork"),
    ...range,
    date: Schema.optional(date),
    entryTier: Schema.optional(coworkTier),
    monitorOption: Schema.optional(monitor),
    stay: Schema.optional(Schema.Literals(["day", "overnight"])),
  }),
  Schema.Struct({
    kind: Schema.Literal("meeting-room"),
    ...range,
    ...interval,
  }),
  Schema.Struct({
    kind: Schema.Literal("office"),
    ...range,
    ...interval,
    seats: Schema.optional(seats),
  }),
  Schema.Struct({ kind: Schema.Literal("table"), ...range, seats }),
]);

const meetingRoomStartTimesQuerySchema = Schema.Struct({
  kind: Schema.Literal("meeting-room"),
  mode: Schema.Literal("start-times"),
  date: plainDate,
  duration,
});

const tableSlotsQuerySchema = Schema.Struct({
  kind: Schema.Literal("table"),
  mode: Schema.Literal("table-slots"),
  date: plainDate,
  seats,
});

const workspaceAvailabilityResponseSchema = Schema.Struct({
  date: Schema.optional(date),
  ...range,
  unavailableDates: Schema.Array(date),
  reservedDeskWorkstationRequiredDates: Schema.Array(date),
  unavailableCoworkTiers: Schema.Array(coworkTier),
  meetingRoomUnavailable: Schema.Boolean,
  officeUnavailable: Schema.Boolean,
  unavailableMonitorOptions: Schema.Array(monitor),
  notices: Schema.Array(
    Schema.Struct({
      date,
      startsAt: Schema.String,
      endsAt: Schema.String,
      summary: Schema.optional(Schema.String),
    })
  ),
});

const startTime = {
  startDateTime: localDateTime,
  startsAt: instantString,
  endsAt: instantString,
};

const meetingRoomStartTimesResponseSchema = Schema.Struct({
  date: plainDate,
  duration,
  startTimes: Schema.Array(
    Schema.Struct({
      ...startTime,
      earlySetupAvailable: Schema.Boolean,
    })
  ),
  unavailableStartTimes: Schema.Array(Schema.Struct(startTime)),
});

const meetingRoomUnavailableDatesResponseSchema = Schema.Struct({
  from: plainDate,
  to: plainDate,
  unavailableDates: Schema.Array(plainDate),
  durations: Schema.Array(
    Schema.Struct({
      duration,
      unavailableDates: Schema.Array(plainDate),
    })
  ),
});

const tableSlotsAvailabilitySchema = Schema.Struct({
  date: plainDate,
  seats,
  slotMinutes: Schema.Literal(15),
  usableFrom: localTime,
  usableUntil: Schema.NullOr(localTime),
  availableStarts: Schema.Array(localTime),
  availableEndsByStart: Schema.Array(
    Schema.Struct({
      startTime: localTime,
      endTimes: Schema.Array(localTime),
    })
  ),
});

const availabilityOptions = {
  replacementToken: Schema.optionalKey(Schema.String),
  coworkPasses: Schema.Boolean,
  teamTable: Schema.Boolean,
};

export class ReservationAvailabilityQueryRejected extends Schema.TaggedError<ReservationAvailabilityQueryRejected>()(
  "ReservationAvailabilityQueryRejected",
  {
    reason: Schema.Literals([
      "invalid",
      "team-table-closed",
      "replacement-lookup-unavailable",
    ]),
  }
) {}

const AvailabilityQueryError = Schema.Union([
  ReservationAvailabilityUnavailable,
  ReservationAvailabilityQueryRejected,
]);

export const ReservationAvailabilityQuery = Schema.Struct({
  requireReplacementLookup: Schema.optionalKey(Schema.Literal(true)),
  ...availabilityOptions,
  query: reservationAvailabilityQuerySchema,
});
export const ReservationMeetingStarts = Schema.Struct({
  ...availabilityOptions,
  query: meetingRoomStartTimesQuerySchema,
});
export const ReservationTableSlots = Schema.Struct({
  ...availabilityOptions,
  query: tableSlotsQuerySchema,
});
export const ReservationMeetingDates = Schema.Struct({
  ...availabilityOptions,
  query: Schema.Struct({ from: date, to: date }),
});

const seatCount = Schema.Int.check(Schema.isGreaterThan(0));

/** Last complete month's cowork occupancy, as the FAQ quotes it. */
const FaqOccupancy = Schema.Struct({
  averageReservationsPerDay: Schema.Finite.check(
    Schema.isGreaterThanOrEqualTo(0)
  ),
  coworkSeatCapacity: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
});

export class ReservationAvailabilityRpcs extends RpcGroup.make(
  Rpc.make("ReservationAvailability.query", {
    payload: ReservationAvailabilityQuery,
    success: workspaceAvailabilityResponseSchema,
    error: AvailabilityQueryError,
  }),
  Rpc.make("ReservationAvailability.meetingStartTimes", {
    payload: ReservationMeetingStarts,
    success: meetingRoomStartTimesResponseSchema,
    error: AvailabilityQueryError,
  }),
  Rpc.make("ReservationAvailability.tableSlots", {
    payload: ReservationTableSlots,
    success: tableSlotsAvailabilitySchema,
    error: AvailabilityQueryError,
  }),
  Rpc.make("ReservationAvailability.meetingDates", {
    payload: ReservationMeetingDates,
    success: meetingRoomUnavailableDatesResponseSchema,
    error: AvailabilityQueryError,
  }),
  Rpc.make("ReservationAvailability.tables", {
    success: Schema.Array(Table),
    error: ReservationAvailabilityUnavailable,
  }),
  Rpc.make("ReservationAvailability.activeReservations", {
    payload: Schema.Struct({ startsAt: instant, endsAt: instant }),
    success: Schema.Array(ActiveReservation),
    error: ReservationAvailabilityUnavailable,
  }),
  Rpc.make("ReservationAvailability.calendarLimitations", {
    payload: Schema.Struct({ from: date, to: date }),
    success: Schema.Array(CalendarLimitation),
    error: ReservationAvailabilityUnavailable,
  }),
  Rpc.make("ReservationAvailability.officeSeatCapacity", {
    success: seatCount,
    error: ReservationAvailabilityUnavailable,
  }),
  Rpc.make("ReservationAvailability.faqOccupancy", {
    success: FaqOccupancy,
    error: ReservationAvailabilityUnavailable,
  })
).middleware(CallerContext) {}
