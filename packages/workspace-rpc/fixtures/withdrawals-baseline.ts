import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const mutation = <T extends Schema.Top>(result: T) =>
  Schema.Struct({ result, invalidated: Schema.Array(Schema.String) });
const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const refused = Schema.TaggedStruct("AccountAccessRefused", {
  reason: Schema.String,
  linkReason: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
});
const error = Schema.Union([
  refused,
  Schema.TaggedStruct("WithdrawalUnavailable", {}),
]);
const money = Schema.Struct({
  value: Schema.Int,
  exponent: Schema.Int,
  currency: Schema.String,
});
const contract = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("reservation"), id: Schema.String }),
  Schema.Struct({
    kind: Schema.Literals(["entry-pack", "unlimited-pass"]),
    id: Schema.String,
  }),
]);
const refusal = Schema.Literals([
  "not_withdrawable",
  "business_purpose",
  "period_ended",
  "performance_started",
  "not_found",
  "already_withdrawn",
]);
const quote = Schema.Struct({
  contractId: Schema.String,
  contractLabel: Schema.String,
  customerName: Schema.NullOr(Schema.String),
  receiptEmail: Schema.String,
  paidAmount: money,
  refundAmount: money,
  refundBasis: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("full") }),
    Schema.Struct({
      kind: Schema.Literal("partial"),
      unit: Schema.Literals(["day", "hour", "entry"]),
      unstarted: Schema.Int,
      total: Schema.Int,
    }),
  ]),
  refundTermsKey: Schema.String,
  periodEndsAt: Schema.String,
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
  "Withdrawals.quote": {
    request: Schema.Struct({ contract }),
    success: Schema.Union([
      Schema.Struct({ status: Schema.Literal("available"), quote }),
      Schema.Struct({ status: Schema.Literal("refused"), reason: refusal }),
    ]),
  },
  "Withdrawals.record": {
    request: Schema.Struct({
      contract,
      refundTermsKey: Schema.optionalKey(Schema.String),
      customerName: Schema.optionalKey(Schema.String),
    }),
    success: mutation(
      Schema.Union([
        Schema.Struct({
          status: Schema.Literal("withdrawn"),
          recorded: Schema.Boolean,
          receipt: Schema.Struct({
            withdrawalId: Schema.String,
            submittedAt: Schema.String,
            refundAmount: money,
            receiptEmail: Schema.String,
          }),
        }),
        Schema.Struct({ status: Schema.Literal("refund_changed"), quote }),
        Schema.Struct({ status: Schema.Literal("refused"), reason: refusal }),
        Schema.Struct({ status: Schema.Literal("name_required") }),
      ])
    ),
  },
};

export const readWithdrawalsBaseline = Effect.runSync(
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
      if (!schemas) throw new Error(`No withdrawals baseline for ${tag}`);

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
