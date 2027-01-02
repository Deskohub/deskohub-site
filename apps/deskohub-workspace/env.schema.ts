import {
  backendEnvironmentChecks,
  backendEnvSchema,
} from "@deskohub/workspace-backend/shared/env/workspace-server-env.schema";
import { signingCertificateFingerprintSchema } from "@deskohub/workspace-domain/features/account/native-app";
import { accountingSnapshotKeySetting } from "@deskohub/workspace-domain/features/accounting/accounting-document-snapshot";
import { trustedClientAddressHeaderSchema } from "@deskohub/workspace-domain/shared/deployment/trusted-client-address";
import {
  optionalStringSchema,
  optionalUrlEnvSchema,
  postHogBrowserEnvironmentCheck,
  toEnvSchema,
  workspaceClientEnvSchema,
} from "@deskohub/workspace-domain/shared/env/client-env.schema";
import { Effect, Schema, Struct } from "effect";
import {
  type RemainingBackendSetting,
  remainingBackendSettings,
  requiredBackendSettings,
} from "./remaining-backend-uses";

const mobileMinimumVersionSchema = toEnvSchema(
  Schema.FiniteFromString.check(Schema.isInt())
    .check(Schema.isGreaterThanOrEqualTo(0))
    .check(Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER))
    .pipe(Schema.withDecodingDefaultType(Effect.succeed(0)))
);
const optionalNonEmptyStringSchema = toEnvSchema(
  Schema.optional(Schema.NonEmptyString)
);

const transportSchema = toEnvSchema(
  Schema.optional(Schema.Literals(["local", "rpc"]))
);

/**
 * Settings the website needs for itself and the backend needs too. A backend
 * credential belongs here only when the website's own work needs it, as flag
 * evaluation needs the PostHog API key. Otherwise it is a use to move.
 */
const sharedSettings = [
  // Flag evaluation, analytics and telemetry.
  "POSTHOG_API_HOST",
  "POSTHOG_API_KEY",
  "POSTHOG_FEATURE_FLAG_OVERRIDES",
  "POSTHOG_INGEST_HOST",
  "POSTHOG_LOGS_EXPORT",
  "POSTHOG_PROJECT_ID",
  "POSTHOG_SERVICE_NAME",
  "POSTHOG_SERVICE_NAMESPACE",
  "POSTHOG_TRACES_EXPORT",
  "WORKSPACE_LOG_FORMAT",
  "WORKSPACE_LOG_LEVEL",
  // The deployment and its host.
  "K_REVISION",
  "VERCEL_AUTOMATION_BYPASS_SECRET",
  "VERCEL_DEPLOYMENT_ID",
  "VERCEL_ENV",
  "VERCEL_GIT_COMMIT_SHA",
  "VERCEL_PROJECT_PRODUCTION_URL",
  "VERCEL_URL",
  "WORKSPACE_DEPLOYMENT_ID",
  "WORKSPACE_DEPLOYMENT_STAGE",
  "WORKSPACE_PUBLIC_ORIGIN",
  "WORKSPACE_REVISION_SHA",
  "WORKSPACE_RUNTIME_HOST",
  "WORKSPACE_SERVICE_ROLE",
] as const;

/** Each part of the site that can run here or on the Workspace backend. */
const transportFields = {
  WORKSPACE_ACCOUNT_TRANSPORT: transportSchema,
  WORKSPACE_ADMIN_API_TRANSPORT: transportSchema,
  WORKSPACE_ADMIN_TRANSPORT: transportSchema,
  WORKSPACE_AGENT_TOOLS_TRANSPORT: transportSchema,
  WORKSPACE_AUTH_TRANSPORT: transportSchema,
  WORKSPACE_AVATAR_TRANSPORT: transportSchema,
  WORKSPACE_CAPABILITIES_TRANSPORT: transportSchema,
  WORKSPACE_CHECKOUT_TRANSPORT: transportSchema,
  WORKSPACE_CONTACT_TRANSPORT: transportSchema,
  WORKSPACE_CUSTOMER_API_TRANSPORT: transportSchema,
  WORKSPACE_EMAIL_PREFERENCES_TRANSPORT: transportSchema,
  WORKSPACE_GALLERY_TRANSPORT: transportSchema,
  WORKSPACE_LEGAL_TRANSPORT: transportSchema,
  WORKSPACE_MOBILE_TRANSPORT: transportSchema,
  WORKSPACE_PASSES_TRANSPORT: transportSchema,
  WORKSPACE_POST_ORDER_INVOICE_TRANSPORT: transportSchema,
  WORKSPACE_PROTECTED_RESERVATION_READS_TRANSPORT: transportSchema,
  WORKSPACE_REFERRALS_TRANSPORT: transportSchema,
  WORKSPACE_RESERVATION_INVITEES_TRANSPORT: transportSchema,
  WORKSPACE_RESERVATION_READS_TRANSPORT: transportSchema,
  WORKSPACE_WEB_MCP_TRANSPORT: transportSchema,
};

/** Where the backend is and the identity the website calls it with. */
const connectionFields = {
  WORKSPACE_API_ORIGIN: optionalNonEmptyStringSchema,
  WORKSPACE_FRONTEND_SERVICE_ACCOUNT: optionalNonEmptyStringSchema,
  WORKSPACE_GCP_PROJECT_NUMBER: optionalNonEmptyStringSchema,
  WORKSPACE_WIF_POOL: optionalNonEmptyStringSchema,
  WORKSPACE_WIF_PROVIDER: optionalNonEmptyStringSchema,
};

const backendConnectionSchema = Schema.Struct({
  ...transportFields,
  ...connectionFields,
});

/** Every server setting the website itself needs, and nothing else. */
export const websiteServerEnvSchema = Schema.Struct({
  ...Struct.pick(backendEnvSchema.fields, sharedSettings),
  ...backendConnectionSchema.fields,
  // The Apple Developer team of the native app. Without it the site serves
  // no `/.well-known/apple-app-site-association`.
  APPLE_TEAM_ID: toEnvSchema(
    Schema.optional(Schema.String.check(Schema.isPattern(/^[A-Z0-9]{10}$/)))
  ),
  // SHA-256 fingerprint of a debug signing certificate whose app builds may
  // use passkeys in local development only.
  ANDROID_DEBUG_SIGNING_CERT_SHA256: toEnvSchema(
    Schema.optional(signingCertificateFingerprintSchema)
  ),
  GITHUB_STEP_SUMMARY: optionalStringSchema,
  // Compatibility floors default to zero so existing clients remain
  // supported until a deployment deliberately configures a minimum.
  MOBILE_MIN_SUPPORTED_VERSION_CODE: mobileMinimumVersionSchema,
  MOBILE_MIN_SUPPORTED_JS_API_VERSION: mobileMinimumVersionSchema,
  // The ChatGPT app directory's domain verification token, served at
  // `/.well-known/openai-apps-challenge`. Trimmed so a pasted line break
  // doesn't change the served token.
  OPENAI_APPS_CHALLENGE_TOKEN: toEnvSchema(
    Schema.optional(Schema.Trim.check(Schema.isNonEmpty()))
  ),
  PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH: optionalStringSchema,
  VERCEL_BRANCH_URL: optionalStringSchema,
  // Read by `next.config.mjs` at build time for the `Origin-Trial` header.
  WEBMCP_ORIGIN_TRIAL_TOKENS: optionalNonEmptyStringSchema,
  WORKSPACE_CACHE_INVALIDATORS: optionalNonEmptyStringSchema,
  WORKSPACE_E2E_BASE_URL: optionalUrlEnvSchema,
  // The lowercase header the trusted ingress sets to the client address on a
  // container host. Unset, only Vercel's own header is trusted, on Vercel.
  WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER: toEnvSchema(
    Schema.optional(trustedClientAddressHeaderSchema)
  ),
});

/**
 * Vercel supplies the deployment and production hosts. A container host has
 * neither, so it must name its public origin and the header its trusted
 * ingress sets to the client address; without that header no forwarded
 * address is trusted at all.
 */
const deploymentHostEnvironmentCheck = Schema.makeFilter<{
  readonly WORKSPACE_RUNTIME_HOST?: "vercel" | "container" | undefined;
  readonly WORKSPACE_PUBLIC_ORIGIN?: string | undefined;
  readonly WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER?: string | undefined;
  readonly VERCEL_URL?: string | undefined;
  readonly VERCEL_PROJECT_PRODUCTION_URL?: string | undefined;
}>((environment) => {
  if (environment.WORKSPACE_RUNTIME_HOST === "container") {
    return [
      ...(environment.WORKSPACE_PUBLIC_ORIGIN
        ? []
        : [
            {
              path: ["WORKSPACE_PUBLIC_ORIGIN"],
              issue: "A container deployment requires its public origin.",
            },
          ]),
      ...(environment.WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER
        ? []
        : [
            {
              path: ["WORKSPACE_TRUSTED_CLIENT_ADDRESS_HEADER"],
              issue:
                "A container deployment requires the client address header its ingress sets.",
            },
          ]),
    ];
  }
  if (environment.WORKSPACE_PUBLIC_ORIGIN) return undefined;
  return (["VERCEL_URL", "VERCEL_PROJECT_PRODUCTION_URL"] as const)
    .filter((key) => !environment[key])
    .map((key) => ({
      path: [key],
      issue: "Required unless WORKSPACE_PUBLIC_ORIGIN names the public origin.",
    }));
});

/**
 * Production on Vercel serves every part that can run on the backend from
 * there. One left here would run backend code whose settings production no
 * longer holds.
 */
const backendConnectionCheck = Schema.makeFilter<
  Partial<typeof backendConnectionSchema.Type>
>((environment) => [
  ...Struct.keys(connectionFields)
    .filter((name) => environment[name] === undefined)
    .map((name) => ({
      path: [name],
      issue: `${name} is required in production to reach the Workspace backend.`,
    })),
  ...Struct.keys(transportFields)
    .filter((name) => environment[name] !== "rpc")
    .map((name) => ({
      path: [name],
      issue: `${name} must be rpc in production.`,
    })),
]);

/**
 * The website proves itself to the backend with an identity token only Vercel
 * issues, so a container host can't call it and runs the backend code itself.
 */
const containerBackendCheck = Schema.makeFilter<
  Partial<typeof backendConnectionSchema.Type>
>((environment) =>
  Struct.keys(transportFields)
    .filter((name) => environment[name] === "rpc")
    .map((name) => ({
      path: [name],
      issue: `${name} must not be rpc on a container host, which has no identity the Workspace backend accepts.`,
    }))
);

type BackendContract = typeof backendEnvSchema.Type;

const remainingBackendUsesCheck = Schema.makeFilter<
  Readonly<Partial<Pick<BackendContract, RemainingBackendSetting>>>
>((environment) =>
  [...requiredBackendSettings]
    .filter((name) => !String(environment[name] ?? "").trim())
    .map((name) => ({
      path: [name],
      issue: `${name} is required in production while the website still uses it (see remaining-backend-uses.ts).`,
    }))
);

/** The accounting snapshot keys a deployment holds, by setting name. */
export type AccountingSnapshotKeys = Readonly<
  Record<string, string | undefined>
>;

/**
 * The active key id is no use without the key it names, whose setting no
 * contract can list because its name contains the id. Stored records may still
 * need older keys; which ones, only the records know, so nothing here can ask
 * for those.
 */
const activeSnapshotKeyCheck = (keys: AccountingSnapshotKeys) =>
  Schema.makeFilter<
    Readonly<
      Partial<
        Pick<BackendContract, "ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID">
      >
    >
  >(({ ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: id }) => {
    if (!id) return undefined;
    const name = accountingSnapshotKeySetting(id);
    return keys[name]?.trim()
      ? undefined
      : {
          path: [name],
          issue: `${name} is required in production: ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID names it.`,
        };
  });

export type WebsiteEnv = typeof websiteServerEnvSchema.Type &
  typeof workspaceClientEnvSchema.Type;

/**
 * The backend settings website code may find. Production holds only those the
 * remaining uses name, so every other one may be missing.
 */
export type BackendEnv = Pick<BackendContract, RemainingBackendSetting> &
  Partial<Omit<BackendContract, RemainingBackendSetting>>;

/**
 * What the website needs to start at a stage, on a host. Production on Vercel
 * needs its own contract and the settings of the remaining backend uses. Every
 * other stage, and production on a container host, runs backend code inside the
 * website and needs the backend's contract too.
 */
export const createEnvironmentSchema = ({
  accountingSnapshotKeys,
  building,
  host,
  stage,
}: {
  readonly accountingSnapshotKeys: AccountingSnapshotKeys;
  /**
   * Whether this is the production build. Turbo passes it no connection
   * setting, so only a running deployment can check those.
   */
  readonly building: boolean;
  readonly host: string | undefined;
  readonly stage: string | undefined;
}): Schema.Codec<WebsiteEnv & BackendEnv, object> => {
  const websiteFields = {
    ...websiteServerEnvSchema.fields,
    ...workspaceClientEnvSchema.fields,
  };
  if (stage !== "production" || host === "container") {
    const everything = Schema.Struct({
      ...backendEnvSchema.fields,
      ...websiteFields,
    }).check(
      postHogBrowserEnvironmentCheck,
      deploymentHostEnvironmentCheck,
      backendEnvironmentChecks.emailDeliveryPreview,
      backendEnvironmentChecks.googleSignIn,
      backendEnvironmentChecks.paymentProvider,
      backendEnvironmentChecks.featureFlagOverrides
    );
    return stage === "production"
      ? everything.check(
          remainingBackendUsesCheck,
          activeSnapshotKeyCheck(accountingSnapshotKeys),
          backendEnvironmentChecks.betterAuthSecretsProduction,
          containerBackendCheck
        )
      : everything;
  }
  const production = Schema.Struct({
    ...Struct.pick(backendEnvSchema.fields, [...remainingBackendSettings]),
    ...websiteFields,
  }).check(
    postHogBrowserEnvironmentCheck,
    deploymentHostEnvironmentCheck,
    remainingBackendUsesCheck,
    activeSnapshotKeyCheck(accountingSnapshotKeys),
    backendEnvironmentChecks.betterAuthSecretsProduction,
    backendEnvironmentChecks.paymentProvider,
    backendEnvironmentChecks.featureFlagOverrides
  );
  return building ? production : production.check(backendConnectionCheck);
};
