import { expect, test } from "bun:test";
import { Cause, ConfigProvider, Effect, Exit, Layer } from "effect";
import {
  AutomationPlannerWorkerLive,
  AutomationUnitProcessorWorkerLive,
  CampaignDeliveryWorkerLive,
} from "./email-campaign-workers";

/**
 * Placeholder provider config, enough for each layer to reach the feature-flag
 * reads. Nothing connects: the database pool is lazy.
 */
const placeholderConfig = {
  DATABASE_URL: "postgres://user:pass@127.0.0.1:1/db",
  DOTYPOS_API_URL: "https://dotypos.example.test",
  DOTYPOS_BRANCH_ID: "branch",
  DOTYPOS_CLIENT_ID: "client",
  DOTYPOS_CLIENT_SECRET: "secret",
  DOTYPOS_CLOUD_ID: "cloud",
  DOTYPOS_EMPLOYEE_ID: "employee",
  DOTYPOS_REFRESH_TOKEN: "token",
  GOOGLE_CALENDAR_PRIVATE_KEY: "key",
  GOOGLE_CALENDAR_SALES_ID: "sales",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "service-account",
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "limitations",
};

/** Builds `layer` and returns its failure, or an empty string. */
const buildFailure = async <A, E>(layer: Layer.Layer<A, E>) => {
  const exit = await Effect.runPromiseExit(
    Effect.scoped(Layer.build(layer)).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromEnvRecord(placeholderConfig))
      )
    )
  );
  return Exit.isFailure(exit) ? Cause.pretty(exit.cause) : "";
};

for (const [name, buildLayer] of [
  ["automation planner", () => buildFailure(AutomationPlannerWorkerLive)],
  [
    "automation unit processor",
    () => buildFailure(AutomationUnitProcessorWorkerLive),
  ],
  ["campaign delivery", () => buildFailure(CampaignDeliveryWorkerLive)],
] as const) {
  test(`the ${name} worker layer registers feature-flag sources`, async () => {
    expect(await buildLayer()).not.toContain(
      "No workspace feature flag sources"
    );
  });
}
