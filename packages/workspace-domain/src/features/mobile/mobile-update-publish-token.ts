import { Schema } from "effect";

export const MobileUpdatePublishToken = Schema.String.check(
  Schema.isMinLength(32)
);
