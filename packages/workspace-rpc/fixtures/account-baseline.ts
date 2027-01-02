import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const refused = Schema.TaggedStruct("AccountAccessRefused", {
  reason: Schema.String,
  linkReason: Schema.optional(Schema.String),
  code: Schema.optional(Schema.String),
});
const mutation = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, invalidated: Schema.Array(Schema.String) });
const text = Schema.optional(Schema.String);
const address = {
  addressLine1: text,
  addressLine2: text,
  city: text,
  zip: text,
  country: text,
};
const profile = {
  firstName: Schema.String,
  lastName: text,
  phone: text,
  billing: Schema.optional(
    Schema.Union([
      Schema.Struct({ kind: Schema.Literal("personal"), ...address }),
      Schema.Struct({
        kind: Schema.Literal("business"),
        ...address,
        companyName: Schema.String,
        companyId: text,
        vatId: text,
      }),
    ])
  ),
};
const referralOutcome = Schema.Union([
  Schema.Struct({ status: Schema.Literals(["applied", "pending"]) }),
  Schema.Struct({
    status: Schema.Literal("not-applied"),
    reason: Schema.String,
  }),
]);

const company = Schema.Struct({
  companyName: text,
  companyId: text,
  vatId: text,
  ...address,
});

const visit = Schema.Struct({
  id: Schema.String,
  product: Schema.Union([
    Schema.Struct({
      kind: Schema.Literal("cowork"),
      tier: Schema.Literals([
        "basic",
        "plus",
        "profi",
        "open-space",
        "reserved-desk",
      ]),
    }),
    Schema.Struct({ kind: Schema.Literal("meeting-room") }),
    Schema.Struct({ kind: Schema.Literal("office") }),
    Schema.Struct({ kind: Schema.Literal("table") }),
    Schema.Struct({ kind: Schema.Literal("other") }),
  ]),
  status: Schema.Literals([
    "cancelled",
    "confirmed",
    "pending",
    "requires-attention",
  ]),
  startsAt: Schema.NullOr(Schema.String),
  endsAt: Schema.NullOr(Schema.String),
  seats: Schema.NullOr(Schema.Int),
  settlement: Schema.optionalKey(
    Schema.Literals(["paid", "free", "entry-pack"])
  ),
  withdrawal: Schema.optionalKey(
    Schema.Struct({
      eligible: Schema.Boolean,
      periodEndsAt: Schema.String,
    })
  ),
});
const customerProfile = Schema.Struct({
  firstName: Schema.String,
  lastName: Schema.NullOr(Schema.String),
  phone: Schema.NullOr(Schema.String),
  billing: Schema.NullOr(Schema.Struct({ kind: Schema.String })),
});
const page = Schema.Union([
  Schema.Struct({ kind: Schema.Literal("unauthenticated") }),
  Schema.Struct({ kind: Schema.Literal("unavailable") }),
  Schema.Struct({
    kind: Schema.Literal("linked"),
    email: Schema.String,
    profile: customerProfile,
    avatar: Schema.Union([
      Schema.Struct({ kind: Schema.Literal("hidden") }),
      Schema.Struct({ kind: Schema.Literal("available") }),
    ]),
    deletion: Schema.Literals(["offered", "pending", "withheld"]),
    referralsEnabled: Schema.Boolean,
    localePreference: Schema.optionalKey(
      Schema.Literals([
        "en-US",
        "cs-CZ",
        "de-DE",
        "uk-UA",
        "sk-SK",
        "vi-VN",
        "hi-IN",
      ])
    ),
    history: Schema.Union([
      Schema.Struct({
        kind: Schema.Literal("available"),
        groups: Schema.Struct({
          current: Schema.Array(visit),
          past: Schema.Array(visit),
          unavailable: Schema.Array(visit),
        }),
      }),
      Schema.Struct({
        kind: Schema.Literal("unavailable"),
        reason: Schema.String,
      }),
    ]),
  }),
]);

const schemasFor = (tag: string) => {
  switch (tag) {
    case "Account.updateProfile":
      return {
        request: Schema.Struct({
          released: Schema.optionalKey(Schema.Boolean),
          phoneRegion: Schema.String,
          profile: Schema.Struct(profile),
        }),
        success: mutation(Schema.Struct({ status: Schema.Literal("updated") })),
      };
    case "Account.completeProfile":
      return {
        request: Schema.Struct({
          released: Schema.optionalKey(Schema.Boolean),
          phoneRegion: Schema.String,
          profile: Schema.Struct({
            ...profile,
            referralCode: text,
            prefilledReferralCode: text,
          }),
          rememberedReferralCode: Schema.optional(Schema.String),
        }),
        success: mutation(
          Schema.Struct({
            completion: Schema.Union([
              Schema.Struct({
                status: Schema.Literal("referral-code-unavailable"),
              }),
              Schema.Struct({
                status: Schema.Literal("completed"),
                referral: Schema.optionalKey(referralOutcome),
              }),
            ]),
            forgetRememberedReferral: Schema.Boolean,
          })
        ),
      };
    case "Account.updateLocalePreference":
      return {
        request: Schema.Struct({ locale: Schema.String }),
        success: mutation(Schema.Struct({ status: Schema.Literal("saved") })),
      };
    case "Account.lookupAresBusiness":
      return {
        request: Schema.Struct({ ico: Schema.String }),
        success: Schema.Union([
          Schema.Struct({ status: Schema.Literal("found"), company }),
          Schema.Struct({ status: Schema.Literal("invalid-ico") }),
          Schema.Struct({ status: Schema.Literal("not-found") }),
          Schema.Struct({ status: Schema.Literal("unavailable") }),
        ]),
      };
    case "Account.customerLink":
      return {
        request: Schema.Void,
        success: Schema.Struct({
          accountId: Schema.NullOr(Schema.String),
          dotyposCustomerId: Schema.NullOr(Schema.String),
        }),
      };
    case "Account.page":
      return {
        request: Schema.Struct({
          referralCode: Schema.optionalKey(Schema.String),
        }),
        success: mutation(page),
      };
    case "Account.storedProfile":
      return {
        request: Schema.Void,
        success: Schema.Struct({
          profile: Schema.NullOr(customerProfile),
        }),
      };
    case "Account.isSignedIn":
      return { request: Schema.Void, success: Schema.Boolean };
    case "Account.savedLocalePreference":
      return {
        request: Schema.Void,
        success: Schema.NullOr(Schema.String),
      };
    default:
      throw new Error(`Unknown account baseline: ${tag}`);
  }
};

export const readAccountBaseline = Effect.runSync(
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
      const schemas = schemasFor(tag);
      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(schemas.success)(bytes);
        case "rejected": {
          const { _tag, reason } = decode(refused)(bytes);
          return { _tag, reason };
        }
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
              Schema.Union([refused, InvalidCaller]),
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
