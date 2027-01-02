import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  reservationIdForOrder,
  type WorkspaceReservationId,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { Effect, Exit, Layer } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import {
  makeRecordingWorkspaceDatabase,
  unusedWorkspaceDatabase,
} from "../../db/recording-database.test-utils";
import { collectQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
} from "../../shared/backend/queue/queue-publisher";
import {
  type PreviewExternalProviders,
  previewExternalProviders,
} from "../../shared/preview-external-providers";
import {
  bindingFor,
  configured,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
import { WorkerPaymentProviders } from "../../workers/payment-provider";
import { WorkspaceReservationRepository } from "../reservation/backend/workspace-reservation.repository";
import { CheckoutAnalytics } from "./backend/analytics/checkout-analytics.service";
import { mockHostedPaymentPath } from "./backend/payment/mock-payment-provider";
import { OrderPaymentHandlers } from "./backend/payment/order-payment-handlers.service";
import { PaymentProviders } from "./backend/payment/payment-provider";
import { LatePaymentRecoveryRepository } from "./backend/repositories/late-payment-recovery.repository";
import { PaymentLifecycleRepository } from "./backend/repositories/payment-lifecycle.repository";
import {
  checkoutHostResponse,
  disabledCheckoutPaymentFailure,
  forbidCheckoutNetwork,
  refusedCheckoutProviders,
  withNexiCredentials,
} from "./checkout-payment-host.test-utils";
import { hostPaymentProvider } from "./checkout-payment-lookup";
import {
  checkoutPaymentMode,
  getProviderRuntime,
  paymentFinalizationRuntime,
  type ReservationFulfillmentRun,
} from "./checkout-payment-runtime";
import { containerPaymentChannel } from "./container-payment-channel";

const orderId = orderIdSchema.make("01a24fb1-f37f-75c0-a1e4-8189ed2a94ca");
const reservationId = reservationIdForOrder(orderId);

/** A publisher whose every publish Cloud Tasks rejects. */
const rejectingPublisher = (attempts: QueuePublication[]) =>
  Layer.succeed(QueuePublisher, {
    publish: (publication) =>
      Effect.suspend(() => {
        attempts.push(publication);
        return Effect.fail(
          new QueueMessageSendError({ topic: publication.topic })
        );
      }),
  });

const reservationHandler = (
  publisher: Layer.Layer<QueuePublisher>,
  fulfillReservation: "queued" | ReservationFulfillmentRun
) =>
  Effect.gen(function* () {
    const payments = yield* paymentFinalizationRuntime({
      provider: "nexi",
      publisher,
      analytics: Layer.mock(CheckoutAnalytics)({}),
      fulfillReservation:
        fulfillReservation === "queued"
          ? "queued"
          : Effect.succeed(fulfillReservation),
    });
    const { byKind } = yield* OrderPaymentHandlers.pipe(
      Effect.provide(
        payments.layer.pipe(
          Layer.provide(
            Layer.mergeAll(
              unusedWorkspaceDatabase,
              Layer.mock(WorkspaceReservationRepository)({}),
              Layer.mock(PaymentLifecycleRepository)({}),
              Layer.mock(LatePaymentRecoveryRepository)({})
            )
          )
        )
      )
    );
    return yield* Effect.fromNullishOr(byKind.reservation);
  }).pipe(Effect.provide(unusedWorkspaceDatabase));

test("an in-process fulfillment run takes over when Cloud Tasks rejects the paid-fulfillment enqueue", async () => {
  const attempts: QueuePublication[] = [];
  const fulfilled: WorkspaceReservationId[] = [];
  await Effect.runPromise(
    Effect.flatMap(
      reservationHandler(rejectingPublisher(attempts), (id) =>
        Effect.sync(() => {
          fulfilled.push(id);
        })
      ),
      (handler) => handler.scheduleFulfillment({ orderId })
    )
  );

  expect(attempts.map((attempt) => attempt.topic)).toEqual([
    "workspace-paid-fulfillment",
  ]);
  expect(fulfilled).toEqual([reservationId]);
});

test("an in-process fulfillment run fulfills a zero-total payment without the queue", async () => {
  const attempts: QueuePublication[] = [];
  const fulfilled: WorkspaceReservationId[] = [];
  await Effect.runPromise(
    Effect.flatMap(
      reservationHandler(rejectingPublisher(attempts), (id) =>
        Effect.sync(() => {
          fulfilled.push(id);
        })
      ),
      (handler) => handler.fulfill(orderId)
    )
  );

  expect(attempts).toEqual([]);
  expect(fulfilled).toEqual([reservationId]);
});

test("a queued channel sends fulfillment to the collected queue messages", async () => {
  const publications: QueuePublication[] = [];
  await Effect.runPromise(
    Effect.flatMap(
      reservationHandler(collectQueuePublications(publications), "queued"),
      (handler) => handler.fulfill(orderId)
    )
  );

  expect(publications).toEqual([
    {
      topic: "workspace-paid-fulfillment",
      message: { orderId },
      options: {
        idempotencyKey: `paid-fulfillment:${orderId}`,
        retentionSeconds: 24 * 60 * 60,
      },
    },
  ]);
});

const syntheticCustomer = {
  name: "Synthetic Customer",
  email: testEmailAddress("delivered+container-checkout-runtime"),
};

const realCustomer = {
  name: "Real Customer",
  email: testEmailAddress("real-customer"),
};

forbidCheckoutNetwork();

test("ordinary checkout defaults to Nexi and respects explicit preview modes", async () => {
  for (const settings of [
    { WORKSPACE_DEPLOYMENT_STAGE: "production" },
    { WORKSPACE_DEPLOYMENT_STAGE: "development" },
    { WORKSPACE_DEPLOYMENT_STAGE: "sandbox" },
    {
      WORKSPACE_DEPLOYMENT_STAGE: "preview",
      WORKSPACE_PAYMENT_PROVIDER: "mock",
      VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-bypass",
    },
    {},
  ] satisfies Settings[]) {
    const runtime = await getProviderRuntime(
      containerPaymentChannel.provider
    ).pipe(
      Effect.provide(
        Layer.merge(unusedWorkspaceDatabase, configured(settings))
      ),
      Effect.runPromise
    );
    expect(runtime.mode).toBe("nexi");

    const inspected = await Effect.gen(function* () {
      const providers = yield* PaymentProviders;
      const selected = yield* providers.selectForCustomer(syntheticCustomer);
      const mockExit = yield* Effect.exit(
        providers.forAttempt("mock").prepareSession({
          amount: { value: 10_000, exponent: 2, currency: "CZK" },
          customer: syntheticCustomer,
          locale: "en-US",
          correlationId: "ordinary-container-check",
          notificationUrl: "https://workspace.example.test/api/payments/nexi",
          resultUrl: "https://workspace.example.test/en-US/checkout/pay/return",
          cancelUrl: "https://workspace.example.test/en-US/checkout/pay/cancel",
        })
      );
      return {
        activeProviders: providers.activeProviders,
        selected,
        mockExit,
      };
    }).pipe(
      Effect.provide(Layer.merge(runtime.providers, configured(settings))),
      Effect.runPromise
    );

    expect(inspected.activeProviders).toEqual(["nexi"]);
    expect(inspected.selected).toBe("nexi");
    expect(inspected.mockExit).toMatchObject({
      _tag: "Failure",
      cause: {
        reasons: [
          {
            error: {
              code: "checkout_failed",
              message: "Test payment sessions are unavailable.",
            },
          },
        ],
      },
    });
  }

  // getProviderRuntime itself retains its explicit-mode semantics unchanged.
  const database = await makeRecordingWorkspaceDatabase();
  const explicitMock = await getProviderRuntime("mock").pipe(
    Effect.provide(
      Layer.merge(
        database.layer,
        configured({ WORKSPACE_DEPLOYMENT_STAGE: "preview" })
      )
    ),
    Effect.runPromise
  );
  expect(explicitMock.mode).toBe("mock");
});

test("an installed API prepares mock checkout only for a synthetic recipient", async () => {
  const runtime = runtimeFor(1878, "api");
  const database = await makeRecordingWorkspaceDatabase();
  const providersLayer = previewExternalProviders({
    binding: bindingFor(runtime),
    role: "api",
    checkoutPayment: "mock",
  });
  const envLayer = Layer.mergeAll(
    providersLayer,
    database.layer,
    configured(runtimeSettingsFor(runtime))
  );

  const resolved = await getProviderRuntime(
    containerPaymentChannel.provider
  ).pipe(Effect.provide(envLayer), Effect.runPromise);
  expect(resolved.mode).toBe("mock");

  const prepared = await Effect.gen(function* () {
    const providers = yield* PaymentProviders;
    const selected = yield* providers.selectForCustomer(syntheticCustomer);
    const adapter = providers.forAttempt(selected);
    const session = yield* adapter.prepareSession({
      amount: { value: 30_000, exponent: 2, currency: "CZK" },
      customer: syntheticCustomer,
      locale: "en-US",
      correlationId: "preview-container-mock",
      notificationUrl:
        "https://deskohub-synthetic-1878.vercel.app/api/preview-payments/mock-payment",
      resultUrl: `https://deskohub-synthetic-1878.vercel.app/en-US/checkout/pay/return/${orderId}`,
      cancelUrl: `https://deskohub-synthetic-1878.vercel.app/en-US/checkout/pay/return/${orderId}?cancelled=1`,
    });
    const hosted = yield* session.create;

    // Synthetic-recipient guard stays enforced on the mock provider.
    const realCustomerExit = yield* Effect.exit(
      adapter.prepareSession({
        amount: { value: 30_000, exponent: 2, currency: "CZK" },
        customer: realCustomer,
        locale: "en-US",
        correlationId: "preview-container-real-customer",
        notificationUrl:
          "https://deskohub-synthetic-1878.vercel.app/api/preview-payments/mock-payment",
        resultUrl: `https://deskohub-synthetic-1878.vercel.app/en-US/checkout/pay/return/${orderId}`,
        cancelUrl: `https://deskohub-synthetic-1878.vercel.app/en-US/checkout/pay/return/${orderId}?cancelled=1`,
      })
    );
    return {
      activeProviders: providers.activeProviders,
      selected,
      hosted,
      realCustomerExit,
    };
  }).pipe(Effect.provide(resolved.providers), Effect.runPromise);

  expect(prepared.activeProviders).toEqual(["mock"]);
  expect(prepared.selected).toBe("mock");
  expect(new URL(prepared.hosted.hostedPage).pathname).toBe(
    mockHostedPaymentPath
  );
  expect(database.statements.length).toBeGreaterThan(0);
  expect(Exit.isFailure(prepared.realCustomerExit)).toBe(true);
});

test("installed checkout and RPC payment attempts stay on the host's mock provider", async () => {
  const runtime = runtimeFor(1878, "api");
  const database = await makeRecordingWorkspaceDatabase();
  const installed = Layer.mergeAll(
    database.layer,
    configured(runtimeSettingsFor(runtime)),
    previewExternalProviders({
      binding: bindingFor(runtime),
      role: "api",
      checkoutPayment: "mock",
    })
  );
  const reference = {
    providerOrderId: "previous-order",
    correlationId: "previous-attempt",
  };
  await Effect.gen(function* () {
    for (const requested of ["nexi", "fallback"] as const) {
      expect(yield* Effect.flip(checkoutPaymentMode(requested))).toMatchObject({
        _tag: "ConfigError",
      });
      expect(yield* Effect.flip(getProviderRuntime(requested))).toMatchObject({
        _tag: "ConfigError",
      });
    }
    const rpc = yield* getProviderRuntime("mock");
    const app = yield* getProviderRuntime(containerPaymentChannel.provider);
    for (const layer of [
      rpc.providers,
      app.providers,
      WorkerPaymentProviders,
    ]) {
      const providers = yield* Effect.provide(
        Effect.service(PaymentProviders),
        layer
      );
      expect(providers.activeProviders).toEqual(["mock"]);
      const other = providers.forAttempt("nexi");
      const unavailable = {
        _tag: "PaymentProviderError",
        message: "Nexi is unavailable on an installed preview.",
      };
      expect(yield* Effect.flip(other.lookup(reference))).toMatchObject(
        unavailable
      );
      expect(
        yield* Effect.flip(
          other.verify({
            ...reference,
            amount: { value: 30_000, exponent: 2, currency: "CZK" },
            securityToken: "",
          })
        )
      ).toMatchObject(unavailable);
      const refused = yield* Effect.flip(
        other.prepareSession({
          amount: { value: 30_000, exponent: 2, currency: "CZK" },
          customer: syntheticCustomer,
          locale: "en-US",
          correlationId: reference.correlationId,
          notificationUrl: "https://workspace.example.test/notify",
          resultUrl: "https://workspace.example.test/return",
          cancelUrl: "https://workspace.example.test/cancel",
        })
      );
      expect(refused.code).toBe("checkout_failed");
    }
  }).pipe(Effect.provide(installed), Effect.runPromise);
  expect(database.statements).toHaveLength(0);

  const ordinary = await getProviderRuntime("fallback").pipe(
    Effect.provide(
      Layer.merge(database.layer, configured(runtimeSettingsFor(runtime)))
    ),
    Effect.runPromise
  );
  expect(ordinary.mode).toBe("fallback");
  expect(
    await Effect.runPromise(
      Effect.service(PaymentProviders).pipe(
        Effect.map((providers) => providers.activeProviders),
        Effect.provide(ordinary.providers)
      )
    )
  ).toEqual(["nexi", "mock"]);
});

test.each([
  ["preview", "xpaysandbox.nexigroup.com", true],
  ["preview", "xpaysandbox.nexigroup.com.example.test", false],
  ["production", "xpaysandbox.nexigroup.com", false],
] as const)(
  "%s pass setup loads Nexi on demand and validates currency overrides for %s",
  async (stage, hostname, currencyAllowed) => {
    const { layer, observedConfigKeys } = observingConfig({
      WORKSPACE_DEPLOYMENT_STAGE: stage,
      NEXI_API_ORIGIN: `https://${hostname}`,
      NEXI_CHECKOUT_CURRENCY_OVERRIDE: "invalid",
    });
    await Effect.gen(function* () {
      const runtime = yield* getProviderRuntime(hostPaymentProvider);
      const providers = yield* Effect.provide(
        Effect.service(PaymentProviders),
        runtime.providers
      );
      expect(providers.activeProviders).toEqual(["nexi"]);
      expect(observedConfigKeys.has("NEXI_API_ORIGIN")).toBe(false);
      const failure = yield* Effect.flip(
        providers.forAttempt("nexi").lookup({
          providerOrderId: "previous-order",
          correlationId: "previous-attempt",
        })
      );
      expect(failure._tag).toBe("PaymentProviderError");
      expect(observedConfigKeys.has("NEXI_CHECKOUT_CURRENCY_OVERRIDE")).toBe(
        currencyAllowed
      );
      // The invalid sandbox override stops a lookup before it can request an API key.
      expect(observedConfigKeys.has("NEXI_API_KEY")).toBe(!currencyAllowed);
    }).pipe(
      Effect.provide(Layer.merge(unusedWorkspaceDatabase, layer)),
      Effect.runPromise
    );
  }
);

test("ordinary refund and recovery reads keep the providers for their stage", async () => {
  const database = await makeRecordingWorkspaceDatabase();
  for (const stage of ["production", "preview", "sandbox", "development"]) {
    const host = Layer.merge(
      database.layer,
      configured({ WORKSPACE_DEPLOYMENT_STAGE: stage })
    );
    const providers = await Effect.service(PaymentProviders).pipe(
      Effect.provide(WorkerPaymentProviders.pipe(Layer.provide(host))),
      Effect.runPromise
    );
    expect(providers.activeProviders).toEqual(
      stage === "preview" || stage === "sandbox" ? ["nexi", "mock"] : ["nexi"]
    );
  }
  expect(database.statements).toHaveLength(0);
});

test("unverified or omitted preview payment settings cannot select an ambient provider", async () => {
  for (const { settings, providers } of refusedCheckoutProviders()) {
    const host = Layer.mergeAll(
      providers,
      unusedWorkspaceDatabase,
      configured(withNexiCredentials(settings))
    );
    const rejected = {
      _tag: "Failure",
      failure: disabledCheckoutPaymentFailure,
    };
    expect(
      await getProviderRuntime(containerPaymentChannel.provider).pipe(
        Effect.provide(host),
        Effect.result,
        Effect.runPromise
      )
    ).toMatchObject(rejected);
    expect(
      await Effect.service(PaymentProviders).pipe(
        Effect.provide(WorkerPaymentProviders.pipe(Layer.provide(host))),
        Effect.result,
        Effect.runPromise
      )
    ).toMatchObject(rejected);
  }
});

test("concurrent web handlers use only their own checkout provider and database", async () => {
  const apiA = runtimeFor(1878, "api");
  const apiB = runtimeFor(18780, "api");
  const worker = runtimeFor(1878, "tasks-worker");
  const dbA = await makeRecordingWorkspaceDatabase();
  const dbB = await makeRecordingWorkspaceDatabase();

  const runInHost = (
    settings: Settings,
    providers: Layer.Layer<PreviewExternalProviders> | undefined,
    database: Layer.Layer<WorkspaceDatabase>,
    correlationId: string
  ) =>
    checkoutHostResponse(
      settings,
      providers,
      database,
      getProviderRuntime(containerPaymentChannel.provider).pipe(
        Effect.flatMap(({ mode, providers: paymentLayer }) =>
          Effect.gen(function* () {
            const payment = yield* PaymentProviders;
            const selected =
              yield* payment.selectForCustomer(syntheticCustomer);
            if (selected === "mock") {
              const prepared = yield* payment
                .forAttempt("mock")
                .prepareSession({
                  amount: { value: 15_000, exponent: 2, currency: "CZK" },
                  customer: syntheticCustomer,
                  locale: "en-US",
                  correlationId,
                  notificationUrl:
                    "https://workspace.example.test/api/preview-payments/mock-payment",
                  resultUrl: `https://workspace.example.test/en-US/checkout/pay/return/${orderId}`,
                  cancelUrl: `https://workspace.example.test/en-US/checkout/pay/return/${orderId}?cancelled=1`,
                });
              yield* prepared.create;
            }
            return { ok: true, mode, selected };
          }).pipe(Effect.provide(paymentLayer), Effect.orDie)
        )
      )
    );

  const inPreview = (
    runtime: ReturnType<typeof runtimeFor>,
    role: "api" | "tasks-worker",
    name: string,
    database?: Layer.Layer<WorkspaceDatabase>
  ) =>
    runInHost(
      runtimeSettingsFor(runtime),
      previewExternalProviders({
        binding: bindingFor(runtime),
        role,
        ...(database && { checkoutPayment: "mock" }),
      }),
      database ?? unusedWorkspaceDatabase,
      name
    );
  const responses = await Promise.all([
    inPreview(apiA, "api", "host-a", dbA.layer),
    inPreview(apiB, "api", "host-b", dbB.layer),
    inPreview(apiB, "api", "host-b-omitted"),
    inPreview(worker, "tasks-worker", "worker"),
    runInHost(
      { WORKSPACE_DEPLOYMENT_STAGE: "production" },
      undefined,
      unusedWorkspaceDatabase,
      "ordinary"
    ),
  ]);
  const mock = { ok: true, mode: "mock", selected: "mock" };
  const denied = {
    ok: false,
    message:
      'SourceError: Preview external provider "checkoutPayment" is disabled for this runtime.',
  };
  expect(responses).toEqual([
    mock,
    mock,
    denied,
    denied,
    { ok: true, mode: "nexi", selected: "nexi" },
  ]);
  expect(dbA.statements).toHaveLength(1);
  expect(dbB.statements).toHaveLength(1);
});
