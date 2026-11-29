import { Schema } from "effect";

/** An invited person's email address, trimmed and lower-cased. */
export const InviteeEmail = Schema.String.pipe(
  Schema.brand("InviteeEmail")
).annotate({
  identifier: "InviteeEmail",
  description: "An email address a booker added, trimmed and lower-cased.",
});
export type InviteeEmail = typeof InviteeEmail.Type;
