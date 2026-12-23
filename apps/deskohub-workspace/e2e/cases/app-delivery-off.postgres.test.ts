import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, mock, test } from "bun:test";
import { DotyposReservationIdSchema } from "@deskohub/dotypos";
import { EmailDeliveryIdSchema } from "@deskohub/email";
import { Cause, Effect, Exit, Layer, Option } from "effect";
import { FetchHttpClient } from "effect/http";
import type { WorkspaceReservationId } from "@/features/reservation/persistence-contracts";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { connectWorkspacePostgresTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import type { WorkspaceE2EStepRunner } from "../case-runner";
import { makeCoworkCheckoutData } from "../checkout/data";
import { preparedReservationForm } from "../checkout/reservation-form-preparation";
import { getDatasourceConfig } from "../config";
import { makeWorkspaceE2EHostedPaymentPermitRecorder } from "../coordination/hosted-payment-permit.service.mock";
import { WorkspaceE2EProviderVerificationPermitServiceMock } from "../coordination/provider-verification-permit.service.mock";
import { makeTestE2EEnvironment } from "../e2e-env.test-fixture";
import { workspaceE2EError } from "../errors";

mock.module("server-only", () => ({}));

// Services load after the module mocks.
const { makeFulfillmentOnPostgres } = await import(
  "@/features/checkout/backend/fulfillment/reservation-fulfillment-postgres.test-utils"
);
const { E2EDatabase } = await import("../integrations/database.service");
const { executeCheckoutFlow } = await import("./checkout");
const { fixtureStep, hostedCheckoutRow } = await import(
  "./checkout.test-utils"
);
const { executeZeroTotalCheckout } = await import("./checkout-zero-total");
const { makeTestE2EConfig } = await import("./e2e-fixtures.test-utils");
const { executeLatePaymentRecovery, latePaymentRecoveryScenarios } =
  await import("./late-payment-recovery");

const testDatabase = await connectWorkspacePostgresTestDatabase();

const timeouts = {
  appDelivery: 1_500,
  appDeliveryStep: 5_000,
  datasource: 700,
};
const baseConfig = makeTestE2EConfig("https://workspace.example.test");
const config = {
  ...baseConfig,
  timeouts: { ...baseConfig.timeouts, ...timeouts },
};
const baseDatasourceConfig = getDatasourceConfig(makeTestE2EEnvironment());
const datasourceConfig = {
  ...baseDatasourceConfig,
  timeouts: { ...baseDatasourceConfig.timeouts, ...timeouts },
};
const unopenedSession = Effect.fail(
  workspaceE2EError("a flow with its browser steps faked opens no session")
);

type FlowRun = {
  readonly orderId: WorkspaceReservationId;
  readonly runStep: WorkspaceE2EStepRunner;
};

const flowInput = ({ runStep }: FlowRun) => {
  const data = makeCoworkCheckoutData(config.baseUrl, "2099-09-01");
  return {
    config,
    data,
    datasourceConfig,
    openSession: unopenedSession,
    preparation: preparedReservationForm,
    runStep,
    state: { data },
  };
};

const paidRow = (orderId: WorkspaceReservationId) =>
  hostedCheckoutRow("paid-attempt", "nexi-order", "nexi", {
    reservation_id: orderId,
    dotypos_reservation_id: DotyposReservationIdSchema.make(
      "synthetic-dotypos-reservation"
    ),
  });

const done = () => Effect.void;
const hostedPayment = (orderId: WorkspaceReservationId) => ({
  check: fixtureStep(done, () => Effect.void),
  open: fixtureStep(done, () =>
    Effect.succeed({
      provider: "nexi" as const,
      complete: () => Effect.void,
      restart: () => Effect.die(new Error("unexpected checkout restart")),
    })
  ),
  read: fixtureStep(done, () => Effect.succeed(paidRow(orderId))),
});

// Each flow with everything before the delivery faked: the order is already
// paid in the database, as the app leaves it for its delivery run.
const paidFlows = [
  {
    name: "a paid checkout",
    run: (flow: FlowRun) => {
      const { preparation, ...input } = flowInput(flow);
      return executeCheckoutFlow(
        {
          ...input,
          flow: {
            id: "checkout-delivery",
            toReservationPreparation: () => preparation,
          },
          openSeparateSession: () => unopenedSession,
        },
        {
          hostedPayment: hostedPayment(flow.orderId),
          preparePayPage: fixtureStep(done, () => Effect.succeed(flow.orderId)),
          replayWebhook: fixtureStep(done, () => Effect.void),
        }
      );
    },
  },
  {
    name: "a zero-total checkout",
    run: (flow: FlowRun) =>
      executeZeroTotalCheckout(
        { ...flowInput(flow), discountCode: "SYNTHETIC" },
        {
          pay: fixtureStep(done, () => Effect.void),
          preparePayPage: fixtureStep(done, () => Effect.succeed(flow.orderId)),
        }
      ),
  },
  {
    name: "a recovered late payment",
    run: (flow: FlowRun) =>
      executeLatePaymentRecovery(
        { ...flowInput(flow), scenario: latePaymentRecoveryScenarios[0] },
        {
          hostedPayment: hostedPayment(flow.orderId),
          preparePayPage: fixtureStep(done, () => Effect.succeed(flow.orderId)),
          recoveredRow: fixtureStep(done, () =>
            Effect.succeed(paidRow(flow.orderId))
          ),
          replayWebhook: fixtureStep(done, () => Effect.void),
        }
      ),
  },
] satisfies ReadonlyArray<{
  readonly name: string;
  readonly run: (flow: FlowRun) => unknown;
}>;

describe.skipIf(!testDatabase)("a paid flow and the app's delivery", () => {
  if (!testDatabase) return;
  const reservationIds: WorkspaceReservationId[] = [];

  afterAll(async () => {
    await testDatabase.pool.query(
      "delete from workspace_reservations where id = any($1)",
      [reservationIds]
    );
  });

  // Runs a flow until its first failure, and reports the step it failed in.
  const runFlow = async (
    { run }: (typeof paidFlows)[number],
    delivery: "on" | "off"
  ) => {
    const { id: orderId } = await Effect.runPromise(
      workspaceFixtures(testDatabase.db).reservation({
        stage: {
          reservation: "confirmed",
          payment: "paid",
          // Switched off, the app takes the paid order and never delivers it.
          fulfillment: delivery === "off" ? "processing" : "not_started",
        },
      })
    );
    reservationIds.push(orderId);
    const steps: string[] = [];
    const runStep: WorkspaceE2EStepRunner = (step) => {
      steps.push(step.id);
      return step.execute;
    };
    if (delivery === "on") {
      const app = makeFulfillmentOnPostgres(testDatabase)(() =>
        Effect.succeed(EmailDeliveryIdSchema.make(`resend-${orderId}`))
      );
      await app.use((fulfillment) => fulfillment.run(orderId));
    }
    const exit = await Effect.runPromiseExit(
      run({ orderId, runStep }).pipe(
        Effect.provide(
          Layer.mergeAll(
            FetchHttpClient.layer,
            Layer.succeed(E2EDatabase, { db: testDatabase.db }),
            makeWorkspaceE2EHostedPaymentPermitRecorder().layer,
            WorkspaceE2EProviderVerificationPermitServiceMock
          )
        )
      )
    );
    const failure = Exit.isFailure(exit)
      ? Option.getOrUndefined(Cause.findErrorOption(exit.cause))
      : undefined;
    return { failure, lastStep: steps.at(-1) };
  };

  for (const flow of paidFlows) {
    test(`${flow.name} fails at its delivery wait while the app's delivery is switched off`, async () => {
      const { failure, lastStep } = await runFlow(flow, "off");

      expect(lastStep).toMatch(/^wait-for-.*delivery$/);
      expect(failure).toMatchObject({
        diagnosticCode: "app_delivery_access_not_issued",
        reason: "timeout",
      });
    });

    test(`${flow.name} gets past its delivery wait once the app delivered`, async () => {
      const { lastStep } = await runFlow(flow, "on");

      // The synthetic order has no payment records, so the flow stops at the
      // check after the wait.
      expect(lastStep).toMatch(/postgres-state$/);
    });
  }
});
