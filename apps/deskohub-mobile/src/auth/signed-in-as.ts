import { Schema } from "effect";

const SignedInAs = Schema.Struct({
  user: Schema.Struct({ id: Schema.String }),
  /** A code's answer names no session. */
  session: Schema.optionalKey(Schema.Struct({ id: Schema.String })),
});

/** Whom a sign-in's own answer says it signed in, and in which session. */
export type SignedInAs = typeof SignedInAs.Type;

/**
 * Reads whom a link's, code's or passkey's answer names. The server always
 * names the user; something between it and the app, such as a Wi-Fi login
 * page, can answer with anything, which names nobody.
 */
export const signedInAs = Schema.decodeUnknownOption(SignedInAs);
