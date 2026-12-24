import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const request = Schema.Struct({ released: Schema.optionalKey(Schema.Boolean) });
const error = Schema.TaggedStruct("ReferralsUnavailable", {});
const mutation = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, invalidated: Schema.Array(Schema.String) });
const summary = Schema.Struct({
  code: Schema.String,
  inviteeCount: Schema.Int,
  eligibleInviteeCount: Schema.Int,
  discount: Schema.String,
  savings: Schema.Array(
    Schema.Struct({
      value: Schema.Int,
      exponent: Schema.Int,
      currency: Schema.String,
    })
  ),
});
const summarySchemas = {
  request: Schema.Struct({
    released: Schema.optionalKey(Schema.Boolean),
    accountId: Schema.NonEmptyString,
    dotyposCustomerId: Schema.NonEmptyString,
  }),
  success: mutation(summary),
  error,
};
const noticeSchemas = {
  request,
  success: mutation(Schema.Struct({ status: Schema.Literal("acknowledged") })),
  error: Schema.Union([
    error,
    Schema.TaggedStruct("ReferralNoticeAccessRefused", {
      reason: Schema.Literals([
        "unauthenticated",
        "deletion-pending",
        "profile-error",
      ]),
    }),
  ]),
};

export const readReferralsBaseline = Effect.runSync(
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
      const schemas =
        tag === "Referrals.accountSummary" ? summarySchemas : noticeSchemas;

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
