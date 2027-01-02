import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const error = Schema.TaggedStruct("PassesUnavailable", {});
const refused = Schema.TaggedStruct("AccountAccessRefused", {
  reason: Schema.String,
  linkReason: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
});
const orderRequest = Schema.Struct({ orderId: Schema.String });
const mutation = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, invalidated: Schema.Array(Schema.String) });
const tier = Schema.Literals([
  "open-space",
  "reserved-desk",
  "reserved-desk-workstation",
]);
const emptyRequest = Schema.Struct({});
const entryPacks = Schema.Union([
  Schema.Literal("unavailable"),
  Schema.Struct({
    held: Schema.Array(
      Schema.Struct({
        orderId: Schema.String,
        tier,
        entryCount: Schema.Int,
        entriesLeft: Schema.Int,
        boughtAt: Schema.optionalKey(Schema.String),
        validUntil: Schema.String,
        status: Schema.Literals(["active", "expired", "depleted", "ended"]),
        bookable: Schema.Boolean,
        canViewOrderStatus: Schema.Boolean,
        gift: Schema.optionalKey(
          Schema.Struct({ buyerName: Schema.optionalKey(Schema.String) })
        ),
      })
    ),
    boughtForOthers: Schema.Array(
      Schema.Struct({
        orderId: Schema.String,
        invitation: Schema.Literals(["not_sent", "pending", "sent", "failed"]),
        claimed: Schema.Boolean,
        canResend: Schema.Boolean,
        maskedHolderEmail: Schema.optionalKey(Schema.String),
        product: Schema.Union([
          Schema.Struct({
            kind: Schema.Literal("entry-pack"),
            tier,
            size: Schema.Literals([5, 10]),
          }),
          Schema.Struct({ kind: Schema.Literal("unlimited"), tier }),
        ]),
      })
    ),
  }),
]);
const unlimitedSummary = {
  orderId: Schema.String,
  tier,
  boughtAt: Schema.optionalKey(Schema.String),
  boughtForYou: Schema.Boolean,
  firstDay: Schema.String,
  lastDay: Schema.String,
  seating: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("shared") }),
    Schema.Struct({
      kind: Schema.Literal("assigned"),
      name: Schema.optionalKey(Schema.String),
    }),
  ]),
  canViewOrderStatus: Schema.Boolean,
  renewable: Schema.Boolean,
  autoRenewal: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        status: Schema.Literal("pending"),
        nextRenewalOn: Schema.String,
        amount: Schema.Struct({
          value: Schema.Int,
          exponent: Schema.Int,
          currency: Schema.String,
        }),
      }),
      Schema.Struct({ status: Schema.Literals(["cancelled", "unavailable"]) }),
    ])
  ),
};
const unlimitedPasses = Schema.Array(
  Schema.Union([
    Schema.Struct({ ...unlimitedSummary, status: Schema.Literal("upcoming") }),
    Schema.Struct({
      ...unlimitedSummary,
      status: Schema.Literal("active"),
      day: Schema.Int,
      totalDays: Schema.Int,
      daysLeft: Schema.Int,
    }),
    Schema.Struct({
      ...unlimitedSummary,
      status: Schema.Literals(["expired", "ended"]),
    }),
  ])
);
const dates = Schema.Array(Schema.String);
const startDates = Schema.Union([
  Schema.Struct({ status: Schema.Literal("unavailable") }),
  Schema.Struct({
    status: Schema.Literal("ready"),
    today: Schema.String,
    lastStartDate: Schema.String,
    starts: Schema.Struct({
      "open-space": dates,
      "reserved-desk": dates,
      "reserved-desk-workstation": Schema.Struct({
        "2x27-qhd": dates,
        "2x32-qhd": dates,
        "2x27-4k": dates,
        "2x32-4k": dates,
      }),
    }),
  }),
]);
const schemasByTag: Readonly<
  Record<
    string,
    {
      readonly request: Schema.Top & { readonly DecodingServices: never };
      readonly success: Schema.Top & { readonly DecodingServices: never };
      readonly error?: Schema.Top & { readonly DecodingServices: never };
    }
  >
> = {
  "Passes.accountEntryPacks": {
    request: emptyRequest,
    success: mutation(entryPacks),
  },
  "Passes.accountUnlimitedPasses": {
    request: emptyRequest,
    success: mutation(unlimitedPasses),
  },
  "Passes.unlimitedStartDates": {
    request: Schema.Struct({
      startsOn: Schema.optionalKey(Schema.String),
      predecessorOrderIds: Schema.optionalKey(Schema.Array(Schema.String)),
    }),
    success: startDates,
  },
  "Passes.resolveEntryPackGiftInvitation": {
    request: Schema.Struct({ secret: Schema.String }),
    success: Schema.NullOr(
      Schema.Struct({
        orderId: Schema.String,
        email: Schema.String,
        holderAccountId: Schema.String,
      })
    ),
  },
  "Passes.entryPackGiftSignIn": {
    request: Schema.Struct({ secret: Schema.String }),
    success: Schema.NullOr(
      Schema.Struct({
        orderId: Schema.String,
        email: Schema.String,
        alreadySignedIn: Schema.Boolean,
      })
    ),
  },
  "Passes.resendEntryPackInvitation": {
    request: orderRequest,
    success: Schema.Literals(["queued", "unavailable"]),
  },
  "Passes.cancelUnlimitedAutoRenewal": {
    request: orderRequest,
    success: Schema.Literals(["cancelled", "unavailable"]),
    error: refused,
  },
};

export const readPassesReadsBaseline = Effect.runSync(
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
      if (!schemas) throw new Error(`No passes baseline for ${tag}`);

      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(schemas.success)(bytes);
        case "rejected":
          return decode(schemas.error ?? error)(bytes);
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
          const failure = Schema.Union([error, refused, InvalidCaller]);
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
