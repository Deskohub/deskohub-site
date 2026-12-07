// Gallery contract frozen on Effect RPC SchemaBinary.
import { Cause, Effect, Exit, Option, Schema } from "effect-rpc-baseline";
import { RpcMessage, RpcSerialization } from "effect-rpc-baseline/rpc";
import type { readBaseline } from "./baseline-reader";

const InvalidCaller = Schema.TaggedStruct("InvalidCallerHeaders", {});
const tags = [
  "Workspace gallery",
  "workspace",
  "gallery",
  "landing-carousel",
  "meeting-room-gallery",
  "meeting-room-hero",
  "ttrpg-room",
  "ttrpg-room-bar",
  "ttrpg-room-workspace",
] as const;
const schemas = {
  request: Schema.Struct({
    expression: Schema.Array(
      Schema.Array(
        Schema.Literals([...tags, ...tags.map((tag) => `!${tag}` as const)])
      )
    ),
    options: Schema.Struct({
      maxResults: Schema.optional(Schema.Finite.check(Schema.isGreaterThan(0))),
      sortBy: Schema.optional(
        Schema.Literals(["created_at", "updated_at", "public_id"])
      ),
      sortDirection: Schema.optional(Schema.Literals(["asc", "desc"])),
    }),
  }),
  success: Schema.Array(
    Schema.Struct({
      public_id: Schema.NonEmptyString,
      asset_id: Schema.optional(Schema.NonEmptyString),
      secure_url: Schema.String,
      url: Schema.String,
      width: Schema.Finite,
      height: Schema.Finite,
      format: Schema.String,
      resource_type: Schema.String,
      version: Schema.optional(Schema.Finite),
      created_at: Schema.String,
      folder: Schema.optional(Schema.String),
      tags: Schema.optional(Schema.Array(Schema.String)),
      context: Schema.optional(
        Schema.Struct({
          custom: Schema.optional(
            Schema.Record(
              Schema.Literals([
                "alt",
                "alt-en-US",
                "alt-cs-CZ",
                "alt-de-DE",
                "alt-uk-UA",
                "alt-sk-SK",
                "alt-vi-VN",
                "alt-hi-IN",
                "caption",
                "caption-en-US",
                "caption-cs-CZ",
                "caption-de-DE",
                "caption-uk-UA",
                "caption-sk-SK",
                "caption-vi-VN",
                "caption-hi-IN",
                "detail",
                "detail-en-US",
                "detail-cs-CZ",
                "detail-de-DE",
                "detail-uk-UA",
                "detail-sk-SK",
                "detail-vi-VN",
                "detail-hi-IN",
              ]),
              Schema.optional(Schema.String)
            )
          ),
        })
      ),
    })
  ),
  error: Schema.TaggedStruct("GalleryUnavailable", {}),
};

export const readGalleryBaseline = Effect.runSync(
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
      if (tag !== "Gallery.images")
        throw new Error(`Unknown Gallery RPC: ${tag}`);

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
