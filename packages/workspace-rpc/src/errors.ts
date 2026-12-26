import { Schema } from "effect";

export class BackendUnavailable extends Schema.TaggedError<BackendUnavailable>()(
  "BackendUnavailable",
  {
    reason: Schema.Literals([
      "authorization",
      "caller",
      "content-type",
      "http-status",
      "protocol",
      "transport",
      // The backend is older than this client and has no such method.
      "unsupported",
    ]),
    causeName: Schema.optionalKey(Schema.Literal("SchemaError")),
    status: Schema.optionalKey(Schema.Int),
  }
) {}
