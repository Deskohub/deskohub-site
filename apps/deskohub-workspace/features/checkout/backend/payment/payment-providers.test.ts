import "@/shared/testing/workspace-test-env";
import "@/shared/testing/deployment-config.test-utils";

import { expect, test } from "bun:test";
import { Effect, Layer } from "effect";
import { WorkspaceDatabase } from "@/db/database.service";
import { runWorkspaceEffect } from "@/shared/backend/workspace-effect";
import {
  resetDeploymentConfig,
  setDeploymentConfig,
} from "@/shared/testing/deployment-config.test-utils";
import { PaymentProviders } from "./payment-provider";
import { PaymentProvidersLive } from "./payment-providers";

test("builds the production payment providers without a mock database layer", async () => {
  const database = WorkspaceDatabase.Default;
  try {
    setDeploymentConfig({
      VERCEL_ENV: "production",
      WORKSPACE_PAYMENT_PROVIDER: "nexi",
    });
    WorkspaceDatabase.Default = Layer.effect(
      WorkspaceDatabase,
      Effect.die(
        new Error("Production payment providers must not build the database.")
      )
    );

    const run = runWorkspaceEffect("test.productionPaymentProviders");
    const providers = await run(
      PaymentProviders.pipe(Effect.provide(PaymentProvidersLive))
    );

    expect(providers.activeProviders).toEqual(["nexi"]);
    expect(
      await run(providers.selectForCustomer({ name: "Test Customer" }))
    ).toBe("nexi");
  } finally {
    WorkspaceDatabase.Default = database;
    resetDeploymentConfig();
  }
});
