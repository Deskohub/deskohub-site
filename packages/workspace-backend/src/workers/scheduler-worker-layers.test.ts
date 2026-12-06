import { expect, test } from "bun:test";
import { Cause, ConfigProvider, Effect, Exit, Layer } from "effect";
import { WorkerPassPurchaseReconciliationLive } from "./pass-purchase-reconciliation-live";
import { WorkerReservationAccessReconciliationLive } from "./reservation-fulfillment-live";
import { WorkerWithdrawalServiceLive } from "./withdrawal-settlement-live";

/**
 * Placeholder provider config, enough for each layer to build with every
 * service it needs, release-gate sources included. Nothing connects.
 */
const placeholderConfig = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  CHECKOUT_PAY_STATE_KEYS: `test:${Buffer.alloc(32, 1).toString("base64url")}`,
  IGLOOHOME_API_URL: "https://igloohome.example.test",
  IGLOOHOME_AUTH_URL: "https://auth.igloohome.example.test",
  IGLOOHOME_CLIENT_ID: "client",
  IGLOOHOME_CLIENT_SECRET: "secret",
  IGLOOHOME_ALGOPIN_TARGET_DEVICE_ID: "device",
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
  ["withdrawal settlement", () => buildFailure(WorkerWithdrawalServiceLive)],
  [
    "pass-purchase reconciliation",
    () => buildFailure(WorkerPassPurchaseReconciliationLive),
  ],
  [
    "reservation access reconciliation",
    () => buildFailure(WorkerReservationAccessReconciliationLive),
  ],
] as const) {
  test(`the ${name} worker layer builds from provider config alone`, async () => {
    const failure = await buildLayer();
    expect(failure).toBe("");
  });
}
