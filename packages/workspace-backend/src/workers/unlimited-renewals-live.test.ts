import { expect, test } from "bun:test";
import { ConfigProvider, Effect } from "effect";
import { runWorkerUnlimitedRenewals } from "./pass-purchase-reconciliation-live";

test("the production worker skips scheduled billing without opening any provider or database", async () => {
  const environment = ConfigProvider.fromEnv({
    env: { WORKSPACE_DEPLOYMENT_STAGE: "production", VERCEL_ENV: "preview" },
  });
  const result = await Effect.runPromise(
    runWorkerUnlimitedRenewals({
      now: Temporal.Instant.from("2034-01-31T23:00:00Z"),
      limit: 1,
    }).pipe(Effect.provideService(ConfigProvider.ConfigProvider, environment))
  );
  expect(result).toBeUndefined();
});
