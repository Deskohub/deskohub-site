import "server-only";

import { Effect, Layer } from "effect";
import { env } from "@/env";
import { runAdministrationPage } from "@/features/administrators/server/administration-request.server";

/**
 * The deployment secrets the Secrets page lists, in display order. `env`
 * reads an empty variable as unset and parses structured values, which the
 * page shows as text.
 */
const readSecrets = () => ({
  BETTER_AUTH_SECRETS: env.BETTER_AUTH_SECRETS,
  CHECKOUT_PAY_STATE_KEYS: env.CHECKOUT_PAY_STATE_KEYS,
  REVIEW_ACCOUNT_CREDENTIALS:
    env.REVIEW_ACCOUNT_CREDENTIALS &&
    JSON.stringify(env.REVIEW_ACCOUNT_CREDENTIALS),
  NEXI_API_KEY: env.NEXI_API_KEY,
  FIO_RECEIVING_ACCOUNTS: env.FIO_RECEIVING_ACCOUNTS,
  GOOGLE_CALENDAR_PRIVATE_KEY: env.GOOGLE_CALENDAR_PRIVATE_KEY,
  EMAIL_API_KEY: env.EMAIL_API_KEY,
  RESEND_WEBHOOK_SECRET: env.RESEND_WEBHOOK_SECRET,
  POSTHOG_API_KEY: env.POSTHOG_API_KEY,
  POSTHOG_EMAIL_SECRET_KEY: env.POSTHOG_EMAIL_SECRET_KEY,
  POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET:
    env.POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET,
  CLOUDINARY_API_SECRET: env.CLOUDINARY_API_SECRET,
});

/** A named secret as the Secrets page lists it. */
export type SecretEntry =
  | { readonly name: string; readonly state: "set"; readonly value: string }
  | { readonly name: string; readonly state: "unset" };

export const toSecretEntries = (
  secrets: Readonly<Record<string, string | undefined>>
): SecretEntry[] =>
  Object.entries(secrets).map(([name, value]) =>
    value === undefined || value.trim() === ""
      ? { name, state: "unset" }
      : { name, state: "set", value }
  );

/**
 * The secrets, read only after the administrator page guard passes, so a
 * request without the grant never evaluates them.
 */
export const loadSecrets = (): Promise<SecretEntry[]> =>
  runAdministrationPage(
    "secrets.list",
    Effect.sync(() => toSecretEntries(readSecrets())),
    Layer.empty
  );
