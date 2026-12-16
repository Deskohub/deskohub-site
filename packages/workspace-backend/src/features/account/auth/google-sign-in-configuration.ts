import { Option, Redacted } from "effect";

/** The Google OAuth client this deployment signs in with. */
export type GoogleSignInCredentials = {
  readonly clientId: string;
  readonly clientSecret: Redacted.Redacted<string>;
};

export type GoogleSignInConfiguration =
  | { readonly kind: "disabled" }
  | {
      readonly kind: "enabled";
      readonly credentials: GoogleSignInCredentials;
    }
  | { readonly kind: "invalid"; readonly message: string };

const configuredValue = (value: string | undefined) =>
  Option.fromNullishOr(value).pipe(
    Option.map((configured) => configured.trim()),
    Option.filter((configured) => configured !== "")
  );

/**
 * Google sign-in is on when both `GOOGLE_CLIENT_ID` and
 * `GOOGLE_CLIENT_SECRET` are set, off when neither is, and a configuration
 * error otherwise. The message never echoes a configured value.
 */
export const resolveGoogleSignInConfiguration = (environment: {
  readonly GOOGLE_CLIENT_ID?: string | undefined;
  readonly GOOGLE_CLIENT_SECRET?: string | undefined;
}): GoogleSignInConfiguration => {
  const clientId = configuredValue(environment.GOOGLE_CLIENT_ID);
  const clientSecret = configuredValue(environment.GOOGLE_CLIENT_SECRET);
  if (Option.isSome(clientId) && Option.isSome(clientSecret)) {
    return {
      kind: "enabled",
      credentials: {
        clientId: clientId.value,
        clientSecret: Redacted.make(clientSecret.value),
      },
    };
  }
  if (Option.isNone(clientId) && Option.isNone(clientSecret)) {
    return { kind: "disabled" };
  }
  return {
    kind: "invalid",
    message:
      "GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be configured together.",
  };
};
