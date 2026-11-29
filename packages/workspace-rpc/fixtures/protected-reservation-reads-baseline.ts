// Freeze the protected-read contract on its original Effect version.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const InvoiceState = Schema.Literals([
  "create",
  "issued",
  "cancelled",
  "unavailable",
]);

const orderId = Schema.String.check(Schema.isUUID());
const reservationRequest = Schema.Struct({ orderId: Schema.NonEmptyString });
const unlimitedRequest = Schema.Struct({ orderId });
const teamTable = Schema.Struct({ name: Schema.optionalKey(Schema.String) });

const ReservationAccessState = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("available"),
    code: Schema.NonEmptyString,
    accessStartsAt: Schema.String,
    accessEndsAt: Schema.String,
    accessDays: Schema.optionalKey(
      Schema.Struct({ from: Schema.String, through: Schema.String })
    ),
    teamTable: Schema.optionalKey(teamTable),
    viewer: Schema.Literals(["customer", "invitee"]),
    bookedBy: Schema.optionalKey(
      Schema.Struct({ name: Schema.NullOr(Schema.String) })
    ),
  }),
  Schema.Struct({ state: Schema.Literal("invalid_link") }),
  Schema.Struct({ state: Schema.Literal("pass-purchase") }),
  Schema.Struct({
    state: Schema.Literal("unavailable"),
    reason: Schema.Literals(["reservation-state", "lookup-failed"]),
    viewer: Schema.optionalKey(Schema.Literal("invitee")),
    teamTable: Schema.optionalKey(teamTable),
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

const UnlimitedAccessState = Schema.Union([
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

const invoice = {
  request: Schema.Struct({ orderId: Schema.NonEmptyString }),
  success: InvoiceState,
  error: Schema.TaggedStruct("ReservationInvoiceUnavailable", {}),
};

const reservation = {
  request: reservationRequest,
  success: ReservationAccessState,
  error: Schema.TaggedStruct("ReservationAccessUnavailable", {}),
};
const unlimited = {
  request: unlimitedRequest,
  success: UnlimitedAccessState,
  error: reservation.error,
};

const schemasForTag = (tag: string) => {
  switch (tag) {
    case "ReservationAccess.state":
      return reservation;
    case "ReservationAccess.unlimitedState":
      return unlimited;
    case "ReservationInvoice.state":
      return invoice;
    default:
      throw new Error(`Unknown protected RPC: ${tag}`);
  }
};

export const readProtectedReservationBaseline = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor, makeUnsafe } = yield* RpcSerialization.RpcSerialization;
    const decode = <
      S extends Schema.Top & { readonly DecodingServices: never },
    >(
      schema: S
    ) => Schema.decodeUnknownSync(codecFor(schema));

    return (
      tag: string,
      kind: Parameters<typeof readBaseline>[1],
      bytes: Uint8Array
    ): unknown => {
      const schemas = schemasForTag(tag);

      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(schemas.success)(bytes);
        case "rejected":
          return decode(schemas.error)(bytes);
        case "invalid-caller":
          return decode(InvalidCaller)(bytes);
        case "request-frame":
        case "exit-frame": {
          const parser = makeUnsafe();
          const midpoint = Math.floor(bytes.length / 2);
          const frames = [
            ...parser.decode(bytes.subarray(0, midpoint)),
            ...parser.decode(bytes.subarray(midpoint)),
          ];
          if (frames.length !== 1)
            throw new Error("Expected one baseline frame");
          const message = Schema.decodeUnknownSync(RpcMessage.EncodedSchema)(
            frames[0]
          );
          if (message._tag === "Request") {
            return {
              ...message,
              payload: decode(schemas.request)(message.payload),
            };
          }
          if (message._tag !== "Exit")
            throw new Error("Expected a baseline exit");
          const failure = Schema.Union([schemas.error, InvalidCaller]);
          const exit = decode(
            Schema.Exit(schemas.success, failure, Schema.Defect())
          )(message.exit);
          return {
            _tag: message._tag,
            requestId: message.requestId,
            exit: Exit.isSuccess(exit)
              ? { _tag: "Success", value: exit.value }
              : {
                  _tag: "Failure",
                  error: Option.getOrThrow(Cause.findErrorOption(exit.cause))
                    ._tag,
                },
          };
        }
      }
    };
  }).pipe(Effect.provide(RpcSerialization.layerSchemaBinary()))
);
