import { Config, Schema } from "effect";

export const developmentApiOrigin = "http://127.0.0.1:8080";

export const developmentApiSecret = Config.schema(
  Schema.Redacted(
    Schema.String.check(Schema.isPattern(/^[A-Za-z0-9_-]{32,}$/))
  ),
  "WORKSPACE_LOCAL_API_SECRET"
);
