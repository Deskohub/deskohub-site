import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext } from "./caller";

const orderId = Schema.String.check(Schema.isUUID());
const reservationRequest = Schema.Struct({ orderId: Schema.NonEmptyString });
const unlimitedRequest = Schema.Struct({ orderId });
const teamTable = Schema.Struct({ name: Schema.optionalKey(Schema.String) });

const accessWindow = {
  accessStartsAt: Schema.String,
  accessEndsAt: Schema.String,
  accessDays: Schema.optionalKey(
    Schema.Struct({ from: Schema.String, through: Schema.String })
  ),
  bookedBy: Schema.optionalKey(
    Schema.Struct({ name: Schema.NullOr(Schema.String) })
  ),
};

export const ReservationAccessState = Schema.Union([
  Schema.Struct({
    ...accessWindow,
    state: Schema.Literal("available"),
    code: Schema.NonEmptyString,
    teamTable: Schema.optionalKey(teamTable),
    viewer: Schema.Literals(["customer", "invitee"]),
  }),
  Schema.Struct({
    state: Schema.Literal("invalid_link"),
    /** Opening the emailed link again helps. Older websites ignore it. */
    reopenLink: Schema.optionalKey(Schema.Literal(true)),
  }),
  Schema.Struct({ state: Schema.Literal("pass-purchase") }),
  Schema.Struct({
    state: Schema.Literal("unavailable"),
    reason: Schema.Literals(["reservation-state", "lookup-failed"]),
    viewer: Schema.optionalKey(Schema.Literal("invitee")),
    teamTable: Schema.optionalKey(teamTable),
    /**
     * Present before the day access starts: when the code will show. A
     * website from before the field reads a plain unavailable state, so the
     * two can be released in either order.
     */
    upcoming: Schema.optionalKey(
      Schema.Struct({ ...accessWindow, codeShownFrom: Schema.String })
    ),
  }),
]);

const passPeriod = {
  tier: Schema.Literals([
    "open-space",
    "reserved-desk",
    "reserved-desk-workstation",
  ]),
  validFrom: Schema.String,
  validUntil: Schema.String,
};
const passDay = {
  ...passPeriod,
  date: Schema.String,
  day: Schema.Int,
  totalDays: Schema.Int,
  continuesTomorrow: Schema.Boolean,
};

export const UnlimitedAccessState = Schema.Union([
  Schema.Struct({ state: Schema.Literal("sign-in") }),
  Schema.Struct({ state: Schema.Literal("not-found") }),
  Schema.Struct({ ...passPeriod, state: Schema.Literal("before-start") }),
  Schema.Struct({
    ...passPeriod,
    state: Schema.Literal("ended"),
    renewalOrderId: Schema.optionalKey(orderId),
  }),
  Schema.Struct({ ...passDay, state: Schema.Literal("closed") }),
  Schema.Struct({ ...passDay, state: Schema.Literal("retry") }),
  Schema.Struct({
    ...passDay,
    state: Schema.Literal("available"),
    code: Schema.NonEmptyString,
    endsAt: Schema.String,
    deskLabel: Schema.optionalKey(Schema.String),
  }),
]);

export class ReservationAccessUnavailable extends Schema.TaggedError<ReservationAccessUnavailable>()(
  "ReservationAccessUnavailable",
  {}
) {}

export class ReservationAccessRpcs extends RpcGroup.make(
  Rpc.make("ReservationAccess.state", {
    payload: reservationRequest,
    success: ReservationAccessState,
    error: ReservationAccessUnavailable,
  }),
  Rpc.make("ReservationAccess.unlimitedState", {
    payload: unlimitedRequest,
    success: UnlimitedAccessState,
    error: ReservationAccessUnavailable,
  })
).middleware(CallerContext) {}
