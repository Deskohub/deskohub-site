import "@/shared/polyfills/temporal";

import { expect, test } from "bun:test";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { makeCoworkCheckoutData } from "../checkout/data";
import { preparedReservationForm } from "../checkout/reservation-form-preparation";
import { getDatasourceConfig } from "../config";
import { makeTestE2EEnvironment } from "../e2e-env.test-fixture";
import { fixtureStep } from "./checkout.test-utils";
import {
  makeTestE2EConfig,
  unboundCaseServices,
  unreadableBrowserSession,
} from "./e2e-fixtures.test-utils";
import {
  executeLatePaymentRecovery,
  latePaymentRecoveryScenarios,
} from "./late-payment-recovery";

// The mock connection fallback watches the attempt in the database before it
// submits. The database is unopened and the page unreadable, so a launch that
// may move to mock dies at the database, and a real-provider one fails at the
// page.
test.each(latePaymentRecoveryScenarios)(
  "$id stays on the real provider in fallback mode",
  async (scenario) => {
    const config = {
      ...makeTestE2EConfig("https://workspace.example.test"),
      paymentProvider: "fallback" as const,
    };
    const data = makeCoworkCheckoutData(config.baseUrl, "2099-09-01");
    const exit = await Effect.runPromiseExit(
      executeLatePaymentRecovery(
        {
          config,
          data,
          datasourceConfig: getDatasourceConfig(makeTestE2EEnvironment()),
          openSession: Effect.succeed(unreadableBrowserSession),
          preparation: preparedReservationForm,
          runStep: (step) => step.execute,
          scenario,
          state: { data },
        },
        {
          preparePayPage: fixtureStep(
            () => undefined,
            () => Effect.succeed(workspaceReservationIdSchema.make("order-id"))
          ),
        }
      ).pipe(
        Effect.provide(
          Layer.mergeAll(FetchHttpClient.layer, unboundCaseServices)
        )
      )
    );

    expect(
      Exit.isFailure(exit)
        ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))?.operation
        : exit
    ).toBe("read checkout pay page URL");
  }
);
