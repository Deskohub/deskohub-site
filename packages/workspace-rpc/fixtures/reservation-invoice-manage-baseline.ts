// Freeze the post-order invoice management contract on its original Effect version.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const error = Schema.TaggedStruct("ReservationInvoiceUnavailable", {});
const address = Schema.Struct({
  line1: Schema.String,
  line2: Schema.optional(Schema.String),
  city: Schema.String,
  postalCode: Schema.String,
  country: Schema.String,
});
const schemasByTag: Readonly<
  Record<
    string,
    {
      readonly request: Schema.Top & { readonly DecodingServices: never };
      readonly success: Schema.Top & { readonly DecodingServices: never };
    }
  >
> = {
  "ReservationInvoice.manage": {
    request: Schema.Union([
      Schema.Struct({
        operation: Schema.Literal("create"),
        orderId: Schema.NonEmptyString,
        address,
      }),
      Schema.Struct({
        operation: Schema.Literal("resend"),
        orderId: Schema.NonEmptyString,
      }),
    ]),
    success: Schema.Union([
      Schema.Struct({
        status: Schema.Literals(["created", "already-issued"]),
        delivered: Schema.Boolean,
      }),
      Schema.Struct({ status: Schema.Literal("resent") }),
    ]),
  },
};

export const readReservationInvoiceManageBaseline = Effect.runSync(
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
      const schemas = schemasByTag[tag];
      if (!schemas)
        throw new Error(`No invoice management baseline for ${tag}`);

      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(schemas.success)(bytes);
        case "rejected":
          return decode(error)(bytes);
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
          const failure = Schema.Union([error, InvalidCaller]);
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
