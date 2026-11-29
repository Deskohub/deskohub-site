import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const error = Schema.TaggedStruct("LegalUnavailable", {});
const mutation = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, invalidated: Schema.Array(Schema.String) });
const locale = Schema.String;
const consentStatus = Schema.Literals(["absent", "active", "withdrawn"]);
const management = Schema.Struct({
  pending: Schema.optionalKey(Schema.String),
  session: Schema.optionalKey(Schema.String),
});
const rejection = Schema.Struct({
  status: Schema.Literal("rejected"),
  reason: Schema.Literals([
    "invalid-link",
    "pending-confirmation-required",
    "stale-context",
  ]),
});
const managementRequest = Schema.Struct({ management, context: Schema.String });
const managementOutcome = (status: string) =>
  mutation(
    Schema.Struct({
      outcome: Schema.Union([
        Schema.Struct({ status: Schema.Literal(status) }),
        rejection,
      ]),
      cookieWrites: Schema.Array(
        Schema.Union([
          Schema.Struct({
            kind: Schema.Literal("session"),
            token: Schema.String,
            expiresAt: Schema.String,
          }),
          Schema.Struct({ kind: Schema.Literal("clear") }),
        ])
      ),
    })
  );

const legalSchemas: Readonly<
  Record<
    string,
    {
      readonly request: Schema.Codec<unknown, unknown>;
      readonly success: Schema.Codec<unknown, unknown>;
      readonly error: typeof error;
    }
  >
> = {
  "Legal.marketingPreferences": {
    request: Schema.Struct({ management }),
    success: mutation(
      Schema.Union([
        Schema.Struct({
          status: consentStatus,
          source: Schema.Literal("link"),
          context: Schema.String,
          dismissalContext: Schema.String,
        }),
        Schema.Struct({
          status: consentStatus,
          source: Schema.Literal("account"),
          context: Schema.String,
        }),
        Schema.Struct({
          status: Schema.Literal("pending-link"),
          context: Schema.String,
          dismissalContext: Schema.String,
        }),
        Schema.Struct({
          status: Schema.Literal("invalid-link"),
          dismissalContext: Schema.String,
        }),
        Schema.Struct({ status: Schema.Literal("unavailable") }),
      ])
    ),
    error,
  },
  "Legal.saveMarketingPreferences": {
    request: Schema.Struct({
      management,
      source: Schema.Literals(["link", "account"]),
      context: Schema.String,
      granted: Schema.Boolean,
      locale,
      documentHash: Schema.String,
    }),
    success: mutation(
      Schema.Union([
        Schema.Struct({ status: Schema.Literal("saved") }),
        rejection,
      ])
    ),
    error,
  },
  "Legal.confirmMarketingManagement": {
    request: managementRequest,
    success: managementOutcome("confirmed"),
    error,
  },
  "Legal.clearMarketingManagement": {
    request: managementRequest,
    success: managementOutcome("cleared"),
    error,
  },
  "Legal.analyticsPreference": {
    request: Schema.Struct({}),
    success: Schema.Union([
      Schema.Struct({ status: Schema.Literal("signed-out") }),
      Schema.Struct({
        status: Schema.Literal("available"),
        granted: Schema.Boolean,
      }),
    ]),
    error,
  },
  "Legal.saveAnalyticsPreference": {
    request: Schema.Struct({
      granted: Schema.Boolean,
      locale,
      documentHash: Schema.String,
    }),
    success: mutation(
      Schema.Union([
        Schema.Struct({ status: Schema.Literal("signed-out") }),
        Schema.Struct({
          status: Schema.Literal("recorded"),
          accountId: Schema.String,
          decidedAt: Schema.String,
          personAnonymisation: Schema.NullOr(
            Schema.Struct({ reason: Schema.Literal("withdrawn-account") })
          ),
        }),
      ])
    ),
    error,
  },
  "Legal.recordDeviceAnalyticsConsent": {
    request: Schema.Struct({
      occasion: Schema.Literals(["hydration", "banner_save"]),
      choice: Schema.NullOr(
        Schema.Struct({
          decision: Schema.Literals(["grant", "withdraw"]),
          locale,
          decidedAt: Schema.NullOr(Schema.String),
          documentHash: Schema.String,
        })
      ),
    }),
    success: mutation(
      Schema.Struct({ withdrawnAt: Schema.NullOr(Schema.String) })
    ),
    error,
  },
  "Legal.resolveSilentAnalyticsGrant": {
    request: Schema.Struct({
      deviceHoldsConsentCookie: Schema.Boolean,
      privacyNoticeVersions: Schema.Record(Schema.String, Schema.String),
    }),
    success: Schema.Struct({ grantedAt: Schema.NullOr(Schema.String) }),
    error,
  },
};

export const readLegalBaseline = Effect.runSync(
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
      const schemas = legalSchemas[tag];
      if (!schemas) throw new Error(`No legal baseline schemas for ${tag}`);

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
