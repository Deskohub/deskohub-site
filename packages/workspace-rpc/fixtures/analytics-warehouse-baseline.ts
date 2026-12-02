// AnalyticsWarehouse contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const NullableString = Schema.NullOr(Schema.String);
const retryAfter = {
  retryAfterSeconds: Schema.Int.check(Schema.isGreaterThanOrEqualTo(1)),
};
const schemas = {
  request: Schema.Struct({
    authorization: Schema.optionalKey(Schema.RedactedFromValue(Schema.String)),
    since: Schema.optionalKey(Schema.String),
    cursor: Schema.optionalKey(Schema.String),
  }),
  success: Schema.Struct({
    results: Schema.Array(
      Schema.Struct({
        id: Schema.String,
        firstName: NullableString,
        lastName: NullableString,
        companyName: NullableString,
        email: NullableString,
        phone: NullableString,
        addressLine1: NullableString,
        addressLine2: NullableString,
        city: NullableString,
        zip: NullableString,
        country: NullableString,
        birthday: NullableString,
        _discountGroupId: NullableString,
        points: NullableString,
        tags: Schema.NullOr(Schema.Array(Schema.String)),
        created: NullableString,
        versionDate: NullableString,
        deleted: Schema.Boolean,
      })
    ),
    next_cursor: NullableString,
  }),
  error: Schema.Union([
    Schema.TaggedStruct("DotyposCustomerSourceDisabled", {}),
    Schema.TaggedStruct("DotyposCustomerSourceUnauthorized", {}),
    Schema.TaggedStruct("InvalidDotyposCustomerSourceQuery", {}),
    Schema.TaggedStruct("DotyposCustomerExportBudgetSpent", retryAfter),
    Schema.TaggedStruct("DotyposCustomerExportBudgetUnavailable", {}),
    Schema.TaggedStruct("DotyposCustomersRateLimited", retryAfter),
    Schema.TaggedStruct("DotyposCustomersUnavailable", {}),
    Schema.TaggedStruct("DotyposCustomerSourceUnavailable", {}),
  ]),
};

export const readAnalyticsWarehouseBaseline = Effect.runSync(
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
      if (tag !== "AnalyticsWarehouse.dotyposCustomers")
        throw new Error(`Unknown AnalyticsWarehouse RPC: ${tag}`);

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
