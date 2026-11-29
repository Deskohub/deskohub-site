import { Schema } from "effect-rpc-baseline";

const date = Schema.String.check(Schema.isPattern(/^\d{4}-\d{2}-\d{2}$/));
const time = Schema.String.check(Schema.isPattern(/^\d{2}:\d{2}$/));
const instant = Schema.String.check(
  Schema.makeFilter((value) => Number.isFinite(Date.parse(value)))
);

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

const unavailable = Schema.TaggedStruct(
  "ReservationAvailabilityUnavailable",
  {}
);
const rejected = Schema.TaggedStruct("ReservationAvailabilityQueryRejected", {
  reason: Schema.Literals([
    "invalid",
    "team-table-closed",
    "replacement-lookup-unavailable",
  ]),
});
const reject = Schema.Union([unavailable, rejected]);

type BinarySchema = Schema.Top & { readonly DecodingServices: never };
const definitions = new Map<
  string,
  {
    readonly requestSchema: BinarySchema;
    readonly successSchema: BinarySchema;
    readonly rejectedSchema: typeof reject;
  }
>([
  [
    "ReservationAvailability.query",
    {
      requestSchema: Schema.Struct({
        ...availabilityOptions,
        query: reservationAvailabilityQuerySchema,
        requireReplacementLookup: Schema.optionalKey(Schema.Literal(true)),
      }),
      successSchema: workspaceAvailabilityResponseSchema,
      rejectedSchema: reject,
    },
  ],
  [
    "ReservationAvailability.meetingStartTimes",
    {
      requestSchema: Schema.Struct({
        ...availabilityOptions,
        query: meetingRoomStartTimesQuerySchema,
      }),
      successSchema: meetingRoomStartTimesResponseSchema,
      rejectedSchema: reject,
    },
  ],
  [
    "ReservationAvailability.tableSlots",
    {
      requestSchema: Schema.Struct({
        ...availabilityOptions,
        query: tableSlotsQuerySchema,
      }),
      successSchema: tableSlotsAvailabilitySchema,
      rejectedSchema: reject,
    },
  ],
  [
    "ReservationAvailability.meetingDates",
    {
      requestSchema: Schema.Struct({
        ...availabilityOptions,
        query: Schema.Struct({ from: date, to: date }),
      }),
      successSchema: meetingRoomUnavailableDatesResponseSchema,
      rejectedSchema: reject,
    },
  ],
]);

export const readAvailabilityBaselineSchemas = (tag: string) =>
  definitions.get(tag);
