import { beforeEach, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { CurrentCustomerSession } from "@deskohub/workspace-customer-api";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  layerCallerContextClient,
  PassesCheckoutRpcs,
  RequireCustomer,
} from "@deskohub/workspace-rpc";
import { Data, Effect, Exit, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { collectQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { CheckoutAnalytics } from "../checkout/backend/analytics/checkout-analytics.service";
import type { PaymentChannel } from "../checkout/checkout-payment-runtime";
import { recordSentPaymentAnalytics } from "../checkout/sent-payment-analytics.test-utils";
import { onlyReleased } from "../feature-flags/backend/fixed-release-switches.test-utils";

const accountId = customerAccountIdSchema.make("synthetic-pass-buyer");
const email = testEmailAddress("passes-checkout-rpc");
const orderId = orderIdSchema.make("72823c14-d2de-4a19-94ec-8b70ad590242");
const attempt = {
  id: paymentAttemptIdSchema.make("0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11"),
  workspaceReservationId: null,
  provider: "nexi" as const,
  amount: { value: 115_000, exponent: 2, currency: "CZK" },
};
const timestamp = Temporal.Instant.from("2099-07-01T09:30:00Z");

class SyntheticFailure extends Data.TaggedError("SyntheticFailure")<{
  readonly message: string;
}> {}

let refuses = false;

const sent = await recordSentPaymentAnalytics();

const passServices = await import("./pass-checkout-services");
mock.module("./pass-checkout-services", () => ({
  ...passServices,
  passCheckoutServices: ({
    channel,
  }: {
    readonly channel: PaymentChannel<never, never>;
  }) => channel.analytics,
}));

const passCheckout = await import("./backend/pass-checkout");
mock.module("./backend/pass-checkout", () => ({
  ...passCheckout,
  payPassCheckout: () =>
    Effect.gen(function* () {
      const analytics = yield* CheckoutAnalytics;
      yield* analytics.paymentStarted({ attempt, timestamp });
      yield* analytics.paymentFailed({
        attempt,
        timestamp,
        failureReason: "nexi_hpp_create_failed",
      });
      if (refuses)
        return yield* new SyntheticFailure({ message: "Synthetic refusal." });
      return {
        status: "hosted" as const,
        statusUrl: `/cs-CZ/passes/status/${orderId}`,
        redirectUrl: "https://payments.example.test/hosted",
      };
    }),
}));

const passStatus = await import("./backend/entry-pack-status");
mock.module("./backend/entry-pack-status", () => ({
  ...passStatus,
  loadEntryPackStatus: () =>
    Effect.gen(function* () {
      const analytics = yield* CheckoutAnalytics;
      yield* analytics.paymentCompleted({ attempt, timestamp });
      yield* analytics.paymentAbandoned({ attempt, timestamp });
      if (refuses)
        return yield* new SyntheticFailure({ message: "Synthetic refusal." });
      return { status: "not_found" as const };
    }),
}));

const { PassesCheckoutRpcHandlers } = await import(
  "./passes-checkout-rpc-handlers"
);

// The mocked checkout steps never query it; nothing listens on port 1.
const untouchedDatabase = Layer.merge(
  Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ),
  Layer.effect(
    WorkspaceDatabaseAdvisoryLock,
    Effect.map(SqlClient.SqlClient, (client) =>
      WorkspaceDatabaseAdvisoryLock.make({ client, maxConnections: 1 })
    )
  )
).pipe(
  Layer.provide(
    databasePostgresLayer({
      connectionString: "postgres://127.0.0.1:1/synthetic",
      maxConnections: 1,
      applicationName: "passes-checkout-rpc-handlers-test",
    })
  )
);

const client = RpcTest.makeClient(PassesCheckoutRpcs, { flatten: true });

const call = <A, E>(
  run: (rpc: Effect.Success<typeof client>) => Effect.Effect<A, E>
) =>
  Effect.runPromiseExit(
    client.pipe(
      Effect.flatMap(run),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          PassesCheckoutRpcHandlers,
          CallerContextLive,
          Layer.succeed(RequireCustomer, (effect) =>
            Effect.provideService(effect, CurrentCustomerSession, {
              accountId,
              email,
              locale: null,
            })
          ),
          onlyReleased(),
          collectQueuePublications([]),
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        ).pipe(Layer.provide(untouchedDatabase))
      )
    )
  );

beforeEach(() => {
  sent.length = 0;
  refuses = false;
});

test("PassesCheckout.pay sends its pass payment analytics and lists none in its answer", async () => {
  const expected = (["started", "failed"] as const).map((kind) => ({
    kind,
    paymentAttemptId: attempt.id,
    timestamp: timestamp.toString(),
  }));

  const settled = await call((rpc) =>
    rpc("PassesCheckout.pay", {
      orderId,
      productKind: "entry-pack",
      provider: "nexi",
      terms: [],
      accepted: true,
      acceptedDocuments: [],
    })
  );
  expect(Exit.isSuccess(settled) && settled.value.result.analytics).toEqual([]);
  expect(sent).toEqual(expected);

  sent.length = 0;
  refuses = true;
  const refused = await call((rpc) =>
    rpc("PassesCheckout.pay", {
      orderId,
      productKind: "entry-pack",
      provider: "nexi",
      terms: [],
      accepted: true,
      acceptedDocuments: [],
    })
  );
  expect(Exit.isFailure(refused)).toBe(true);
  expect(sent).toEqual(expected);
});

test("PassesCheckout.refreshPurchaseStatus sends completed and abandoned pass analytics and lists none in its answer", async () => {
  const expected = (["completed", "abandoned"] as const).map((kind) => ({
    kind,
    paymentAttemptId: attempt.id,
    timestamp: timestamp.toString(),
  }));

  const settled = await call((rpc) =>
    rpc("PassesCheckout.refreshPurchaseStatus", {
      orderId,
      viewer: "site",
      provider: "nexi",
    })
  );
  expect(Exit.isSuccess(settled) && settled.value.result.analytics).toEqual([]);
  expect(sent).toEqual(expected);

  sent.length = 0;
  refuses = true;
  const refused = await call((rpc) =>
    rpc("PassesCheckout.refreshPurchaseStatus", {
      orderId,
      viewer: "site",
      provider: "nexi",
    })
  );
  expect(Exit.isFailure(refused)).toBe(true);
  expect(sent).toEqual(expected);
});
