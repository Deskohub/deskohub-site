/**
 * Writes the environment of the production services under test: every setting
 * the release supplies, with made-up values that name only the stand-in
 * providers, and the list of their host names. Usage:
 * `bun settings.ts <directory>`.
 */
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { testEmailAddress } from "@deskohub/test-email";
import { productionBackendSettings } from "@deskohub/workspace-infrastructure/src/config/production-backend-settings";
import { origins, providerHosts, workers } from "./addresses";

const key = () => randomBytes(32).toString("base64url");
const calendarKey = generateKeyPairSync("rsa", { modulusLength: 2048 })
  .privateKey.export({ type: "pkcs8", format: "pem" })
  .toString()
  .replaceAll("\n", "\\n");

const settings: Record<string, string> = {
  DATABASE_URL: "postgresql://postgres:postgres@postgres:5432/postgres",
  BETTER_AUTH_SECRETS: `1:${key()}`,
  RESERVATION_ACCESS_TOKEN_SECRET: key(),
  GOOGLE_CLIENT_ID: "synthetic-google-client",
  GOOGLE_CLIENT_SECRET: key(),

  CHECKOUT_PAY_STATE_KEYS: `synthetic:${key()}`,
  NEXI_API_KEY: key(),
  NEXI_API_ORIGIN: origins.nexi,
  WORKSPACE_WEBHOOKS_ORIGIN: "https://webhooks.test",
  FIO_RECEIVING_ACCOUNTS: JSON.stringify([
    { accountNumber: "1234567890", bankCode: "2010", readToken: key() },
  ]),
  ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "SYNTHETIC",
  ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_SYNTHETIC: key(),

  DOTYPOS_API_URL: origins.dotypos,
  DOTYPOS_BRANCH_ID: "200",
  DOTYPOS_CLIENT_ID: "synthetic-dotypos-client",
  DOTYPOS_CLIENT_SECRET: key(),
  DOTYPOS_CLOUD_ID: "100",
  DOTYPOS_EMPLOYEE_ID: "300",
  DOTYPOS_REFRESH_TOKEN: key(),
  DOTYPOS_RESERVATION_WEBHOOK_SECRET: key(),

  IGLOOHOME_CLIENT_ID: "synthetic-igloohome-client",
  IGLOOHOME_CLIENT_SECRET: key(),
  IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "SYNTHETIC1",
  IGLOOHOME_API_URL: origins.igloohome,
  IGLOOHOME_AUTH_URL: origins.igloohome,

  GOOGLE_CALENDAR_PRIVATE_KEY: calendarKey,
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: testEmailAddress("calendar"),
  GOOGLE_CALENDAR_SALES_ID: "sales",
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "limitations",

  EMAIL_API_KEY: key(),
  RESEND_WEBHOOK_SECRET: `whsec_${key()}`,
  EMAIL_CAMPAIGN_ADMIN_INBOX: testEmailAddress("inbox"),
  EMAIL_CAMPAIGN_FROM: testEmailAddress("campaigns"),
  EMAIL_CAMPAIGN_REPLY_TO: testEmailAddress("replies"),

  CLOUDINARY_API_KEY: "synthetic-cloudinary",
  CLOUDINARY_API_SECRET: key(),
  NEXT_PUBLIC_CLOUDINARY_CLOUD_NAME: "synthetic",
  MOBILE_UPDATES_SIGNING_PRIVATE_KEY: "synthetic",
  MOBILE_UPDATES_PUBLISH_TOKEN: key(),

  NEXT_PUBLIC_POSTHOG_PROJECT_TOKEN: "synthetic-project",
  POSTHOG_INGEST_HOST: origins.posthog,
  POSTHOG_API_HOST: origins.posthog,
  POSTHOG_API_KEY: key(),
  POSTHOG_PROJECT_ID: "1",
  ANALYTICS_WAREHOUSE_SOURCE_TOKEN: key(),

  // What the stack and the image set in production.
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  WORKSPACE_LOG_LEVEL: "Info",
  WORKSPACE_PUBLIC_ORIGIN: origins.website,
  POSTHOG_LOGS_EXPORT: "production-only",
  POSTHOG_TRACES_EXPORT: "production-only",
  WORKSPACE_TASKS_PROJECT_ID: "synthetic",
  WORKSPACE_TASKS_LOCATION: "europe-west3",
  WORKSPACE_TASKS_AUDIENCE: workers.tasks,
  WORKSPACE_TASKS_INVOKER_EMAIL: workers.tasksInvoker,
  WORKSPACE_SCHEDULER_AUDIENCE: workers.scheduler,
  WORKSPACE_SCHEDULER_INVOKER_EMAIL: workers.schedulerInvoker,
  WORKSPACE_CACHE_INVALIDATION_FRONTEND_ORIGIN: origins.website,
};

const isSupplied = (name: string) =>
  name.endsWith("*")
    ? Object.keys(settings).some((key) => key.startsWith(name.slice(0, -1)))
    : name in settings;
const missing = Object.entries(productionBackendSettings).flatMap(
  ([name, setting]) =>
    setting.from === "deploy" && !("optional" in setting) && !isSupplied(name)
      ? [name]
      : []
);
if (missing.length > 0) {
  throw new Error(`Production requires more settings: ${missing.join(", ")}`);
}

const [directory] = process.argv.slice(2);
if (!directory) throw new Error("Name the directory to write settings to.");
writeFileSync(
  join(directory, "production.env"),
  Object.entries(settings)
    .map(([name, value]) => `${name}=${value}\n`)
    .join(""),
  { mode: 0o600 }
);
writeFileSync(join(directory, "hosts"), `${providerHosts.join("\n")}\n`);
