import { Schema } from "effect";

export const decodeTask = Schema.decodeUnknownSync(
  Schema.Struct({
    task: Schema.Struct({
      name: Schema.String,
      httpRequest: Schema.Struct({
        url: Schema.String,
        httpMethod: Schema.String,
        headers: Schema.Record(Schema.String, Schema.String),
        body: Schema.String,
      }),
    }),
  })
);
