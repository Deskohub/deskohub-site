import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const request = Schema.Struct({ invoiceId: Schema.String });
const callerRefusal = Schema.Union([
  Schema.TaggedStruct("CallerUnauthenticated", {}),
  Schema.TaggedStruct("CallerForbidden", {}),
  Schema.TaggedStruct("CallerAuthenticationUnavailable", {}),
  Schema.TaggedStruct("CallerDeletionPending", {}),
  Schema.TaggedStruct("CallerEmailUnverified", {}),
]);
const unavailable = Schema.TaggedStruct("CustomerInvoicesUnavailable", {
  reason: Schema.Literals([
    "not-configured",
    "unauthenticated",
    "unverified-email",
    "link-required",
    "unavailable",
  ]),
  linkReason: Schema.optional(
    Schema.Literals([
      "not-found",
      "ambiguous",
      "unusable",
      "claimed",
      "deletion-requested",
    ])
  ),
});
const loadFailed = Schema.TaggedStruct("CustomerInvoicesLoadFailed", {
  code: Schema.Literals([
    "account.authority",
    "invoice.read",
    "corrective-document.read",
  ]),
});
const notFound = Schema.TaggedStruct("CustomerInvoiceNotFound", {});
const listSchemas = {
  request: Schema.Void,
  success: Schema.Array(Schema.JsonObject),
  error: Schema.Union([unavailable, loadFailed]),
};
const documentSchemas = {
  request,
  success: Schema.JsonObject,
  error: Schema.Union([unavailable, notFound, loadFailed]),
};
const partialCreditDocumentSchemas = {
  request: Schema.Struct({
    invoiceId: Schema.String,
    creditNoteId: Schema.String,
  }),
  success: Schema.JsonObject,
  error: Schema.Union([unavailable, notFound, loadFailed]),
};

export const readCustomerInvoicesBaseline = Effect.runSync(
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
      let schemas:
        | typeof listSchemas
        | typeof partialCreditDocumentSchemas
        | typeof documentSchemas = documentSchemas;
      if (tag === "CustomerInvoices.list") {
        schemas = listSchemas;
      } else if (tag === "CustomerInvoices.partialCreditDocument") {
        schemas = partialCreditDocumentSchemas;
      }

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
          const failure = Schema.Union([
            schemas.error,
            callerRefusal,
            InvalidCaller,
          ]);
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
