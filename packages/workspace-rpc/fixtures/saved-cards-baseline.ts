import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const mutation = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, invalidated: Schema.Array(Schema.String) });
const error = Schema.Union([
  Schema.TaggedStruct("AccountAccessRefused", {
    reason: Schema.Literals([
      "not-configured",
      "unauthenticated",
      "unverified-email",
      "link-required",
      "unavailable",
    ]),
    linkReason: Schema.optional(Schema.String),
    code: Schema.optional(Schema.String),
  }),
  Schema.TaggedStruct("SavedCardRefused", {
    code: Schema.Literals([
      "unavailable",
      "card_failed",
      "enrollment_limit",
      "enrollment_unresolved",
      "already_started",
    ]),
  }),
  Schema.TaggedStruct("PayStateRejected", {}),
]);
const contractId = Schema.NonEmptyString;
const cards = Schema.Array(
  Schema.Struct({
    contractId,
    circuit: Schema.optionalKey(Schema.String),
    suffix: Schema.optionalKey(Schema.String),
  })
);
const hostedVerification = mutation(
  Schema.Struct({ hostedPage: Schema.NonEmptyString })
);
const verificationStatus = mutation(
  Schema.Struct({
    status: Schema.Literals([
      "confirmed",
      "pending",
      "cancelled",
      "failed",
      "not_found",
    ]),
  })
);

const schemasFor = (tag: string) => {
  switch (tag) {
    case "SavedCards.list":
      return { request: Schema.Void, success: cards };
    case "SavedCards.startEnrollment":
      return {
        request: Schema.Struct({ requestId: Schema.String }),
        success: hostedVerification,
      };
    case "SavedCards.startReplacement":
      return {
        request: Schema.Struct({
          orderId: Schema.String,
          requestId: Schema.String,
        }),
        success: hostedVerification,
      };
    case "SavedCards.verifyReplacement":
      return {
        request: Schema.Struct({ orderId: Schema.NonEmptyString }),
        success: verificationStatus,
      };
    case "SavedCards.settleEnrollment":
      return {
        request: Schema.Struct({
          orderId: Schema.NonEmptyString,
          exit: Schema.Literals(["return", "cancel"]),
        }),
        success: verificationStatus,
      };
    case "SavedCards.remove":
      return {
        request: Schema.Struct({ contractId }),
        success: mutation(Schema.Struct({ status: Schema.Literal("removed") })),
      };
    default:
      return {
        request: Schema.Struct({ payState: Schema.String }),
        success: cards,
      };
  }
};

/** Reads recorded saved-card bytes with the published wire shapes. */
export const readSavedCardsBaseline = Effect.runSync(
  Effect.gen(function* () {
    const { codecFor, makeUnsafe } = yield* RpcSerialization.RpcSerialization;
    const decode = <
      S extends Schema.Top & { readonly DecodingServices: never },
    >(
      schema: S
    ) => Schema.decodeUnknownSync(codecFor(schema));
    const errorView = (decoded: typeof error.Type) => {
      switch (decoded._tag) {
        case "AccountAccessRefused":
          return { _tag: decoded._tag, reason: decoded.reason };
        case "SavedCardRefused":
          return { _tag: decoded._tag, code: decoded.code };
        default:
          return { _tag: decoded._tag };
      }
    };

    return (
      tag: string,
      kind: Parameters<typeof readBaseline>[1],
      bytes: Uint8Array
    ): unknown => {
      const schemas = schemasFor(tag);
      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(schemas.success)(bytes);
        case "rejected":
          return errorView(decode(error)(bytes));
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
          const exit = decode(
            Schema.Exit(
              schemas.success,
              Schema.Union([error, InvalidCaller]),
              Schema.Defect()
            )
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
