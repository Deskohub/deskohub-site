// Email administration contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});

const tagged = (tag: string) => Schema.TaggedStruct(tag, {});
const emailsUnavailable = tagged("AdminEmailsUnavailable");
const Locale = Schema.String;
const NullableVersion = Schema.NullOr(Schema.Number);
/** The admin API's encoded email draft, carried as JSON. */
const Draft = Schema.Json;
const Mutation = <S extends Schema.Top>(result: S) =>
  Schema.Struct({ result, invalidated: Schema.Array(Schema.String) });

const schemasFor = (tag: string) => {
  switch (tag) {
    case "AdminEmails.authorizeImageUpload":
      return {
        request: Schema.Void,
        success: Schema.Struct({
          url: Schema.String,
          fields: Schema.Record(Schema.String, Schema.String),
          publicId: Schema.String,
        }),
        error: tagged("AdminEmailImageUploadUnavailable"),
      };
    case "AdminEmails.listLibrary":
      return {
        request: Schema.Void,
        success: Schema.Array(
          Schema.Struct({
            emailId: Schema.String,
            title: Schema.String,
            publishedVersion: NullableVersion,
          })
        ),
        error: emailsUnavailable,
      };
    case "AdminEmails.getReusableEmail":
      return {
        request: Schema.Struct({ emailId: Schema.String, locale: Locale }),
        success: Schema.Union([
          Schema.Struct({
            kind: Schema.Literal("found"),
            email: Schema.Struct({
              emailId: Schema.String,
              title: Schema.String,
              draft: Draft,
              publishedVersion: NullableVersion,
              publishedImageSources: Schema.Array(Schema.String),
              discounts: Schema.Array(
                Schema.Struct({ id: Schema.String, label: Schema.String })
              ),
              imageCloudName: Schema.optionalKey(Schema.String),
            }),
          }),
          Schema.Struct({ kind: Schema.Literal("missing") }),
        ]),
        error: emailsUnavailable,
      };
    case "AdminEmails.createReusableEmail":
      return {
        request: Schema.Struct({ title: Schema.String }),
        success: Mutation(Schema.Struct({ emailId: Schema.String })),
        error: emailsUnavailable,
      };
    case "AdminEmails.writeReusableEmail":
      return {
        request: Schema.Struct({
          emailId: Schema.String,
          draft: Draft,
          publish: Schema.Boolean,
        }),
        success: Mutation(Schema.Struct({ publishedVersion: NullableVersion })),
        error: Schema.Union([
          tagged("AdminEmailNotFound"),
          tagged("AdminEmailPublicationInvalid"),
          emailsUnavailable,
        ]),
      };
    case "AdminEmails.previewDraft":
      return {
        request: Schema.Struct({
          draft: Draft,
          locale: Locale,
          values: Schema.optionalKey(
            Schema.Record(
              Schema.String,
              Schema.Union([
                Schema.TaggedStruct("Resolved", { value: Schema.Json }),
                Schema.TaggedStruct("Fallback", { text: Schema.String }),
              ])
            )
          ),
          omittedFields: Schema.optionalKey(Schema.Array(Schema.String)),
        }),
        success: Schema.Struct({ subject: Schema.String, html: Schema.String }),
        error: emailsUnavailable,
      };
    default:
      throw new Error(`Unknown email administration RPC: ${tag}`);
  }
};

/** Reads recorded email administration bytes with the published shapes. */
export const readAdminEmailsBaseline = Effect.runSync(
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
        case "rejected":
          return { _tag: decode(schemas.error)(bytes)._tag };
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
