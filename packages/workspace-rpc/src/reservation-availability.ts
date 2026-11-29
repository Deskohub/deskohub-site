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

export class ReservationAvailabilityRpcs extends RpcGroup.make(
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
  })
).middleware(CallerContext) {}
