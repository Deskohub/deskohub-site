import "server-only";

import { Effect, Layer } from "effect";
import {
  readAccountingDocumentSnapshotSecrets,
  readConfiguredSetting,
} from "@/env";
import { runAdministrationPage } from "@/features/administrators/server/administration-request.server";

/**
 * The deployment secrets the Secrets page lists, grouped by the service they
 * belong to, in display order, with the accounting snapshot keys between.
 */
const accountAndCheckoutSecrets = [
  "DATABASE_URL",
  "DATABASE_URL_UNPOOLED",
  "BETTER_AUTH_SECRETS",
  "REVIEW_ACCOUNT_CREDENTIALS",
  "GOOGLE_CLIENT_SECRET",
  "CHECKOUT_PAY_STATE_KEYS",
  "CHECKOUT_RETURN_STATE_TOKEN_SECRET",
  "RESERVATION_ACCESS_TOKEN_SECRET",
] as const;
const providerAndDeploymentSecrets = [
  "NEXI_API_KEY",
  "FIO_RECEIVING_ACCOUNTS",
  "DOTYPOS_CLIENT_SECRET",
  "DOTYPOS_REFRESH_TOKEN",
  "DOTYPOS_RESERVATION_WEBHOOK_SECRET",
  "IGLOOHOME_CLIENT_SECRET",
  "GOOGLE_CALENDAR_PRIVATE_KEY",
  "EMAIL_API_KEY",
  "RESEND_WEBHOOK_SECRET",
  "POSTHOG_API_KEY",
  "POSTHOG_PERSON_PRIVACY_API_KEY",
  "POSTHOG_EMAIL_SECRET_KEY",
  "POSTHOG_EMAIL_WEBHOOK_SIGNING_SECRET",
  "ANALYTICS_WAREHOUSE_SOURCE_TOKEN",
  "CLOUDINARY_API_KEY",
  "CLOUDINARY_API_SECRET",
  "MOBILE_UPDATES_PUBLISH_TOKEN",
  "MOBILE_UPDATES_SIGNING_PRIVATE_KEY",
  "CRON_SECRET",
  "VERCEL_AUTOMATION_BYPASS_SECRET",
] as const;

/** As configured, since production's `backendEnv` holds only what it needs. */
const readConfigured = (
  names: readonly Parameters<typeof readConfiguredSetting>[0][]
) =>
  Object.fromEntries(names.map((name) => [name, readConfiguredSetting(name)]));

const readSecrets = () => ({
  ...readConfigured(accountAndCheckoutSecrets),
  ...readAccountingDocumentSnapshotSecrets(),
  ...readConfigured(providerAndDeploymentSecrets),
});

/** A named secret as the Secrets page lists it. */
export type SecretEntry =
  | { readonly name: string; readonly state: "set"; readonly value: string }
  | { readonly name: string; readonly state: "unset" };

const toSecretEntries = (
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
