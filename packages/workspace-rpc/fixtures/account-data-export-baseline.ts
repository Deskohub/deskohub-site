import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const callerRefusal = Schema.Union([
  Schema.TaggedStruct("CallerUnauthenticated", {}),
  Schema.TaggedStruct("CallerForbidden", {}),
  Schema.TaggedStruct("CallerAuthenticationUnavailable", {}),
  Schema.TaggedStruct("CallerDeletionPending", {}),
  Schema.TaggedStruct("CallerEmailUnverified", {}),
]);
const sectionContents = Schema.Struct({
  "identity.json": Schema.Json,
  "dotypos-profile.json": Schema.Json,
  "reservation-history.json": Schema.Json,
  "workspace-reservations.json": Schema.Json,
  "payments.json": Schema.Json,
  "discount-applications.json": Schema.Json,
  "invoices.json": Schema.Json,
  "consents.json": Schema.Json,
  "access-grants.json": Schema.Json,
  "withdrawals.json": Schema.Json,
});
const unavailable = Schema.TaggedStruct("AccountDataExportUnavailable", {});
const loadFailed = Schema.TaggedStruct("AccountDataExportLoadFailed", {
  code: Schema.Literals([
    "account.authority",
    "dotypos.profile",
    "reservations.workspace",
    "reservations.dotypos",
    "payments",
    "late-payment-recoveries",
    "discount-applications",
    "invoices",
    "invoice-deliveries",
    "marketing-consent",
    "legal-evidence",
    "access-grants",
    "withdrawals",
    "archive",
  ]),
  kind: Schema.Literals(["unreadable", "over-limit"]),
});
const snapshot = Schema.Struct({
  generatedAt: Schema.String,
  sections: sectionContents,
});
const schemas = {
  request: Schema.Void,
  success: (tag: string) =>
    tag === "AccountDataExport.availability" ? Schema.Void : snapshot,
  error: Schema.Union([unavailable, loadFailed]),
};

export const readAccountDataExportBaseline = Effect.runSync(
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
      switch (kind) {
        case "request-payload":
          return decode(schemas.request)(bytes);
        case "success":
          return decode(schemas.success(tag))(bytes);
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
          const failure = Schema.Union([
            schemas.error,
            callerRefusal,
            InvalidCaller,
          ]);
          const exit = decode(
            Schema.Exit(schemas.success(tag), failure, Schema.Defect())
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
