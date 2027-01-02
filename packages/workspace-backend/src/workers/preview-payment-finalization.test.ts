import { expect, expectTypeOf, test } from "bun:test";
import type { DotyposService } from "@deskohub/dotypos";
import { DotyposServiceMock } from "@deskohub/dotypos/backend/service.mock";
import { testEmailAddress } from "@deskohub/test-email";
import { type Config, Context, Effect, Layer } from "effect";
import type { WorkspaceDatabase } from "../db/database.service";
import type { WorkspaceDatabaseAdvisoryLock } from "../db/postgres-advisory-lock";
import { makeRecordingAdvisoryLock } from "../db/postgres-advisory-lock.test-utils";
import {
  makeRecordingWorkspaceDatabase,
  unusedWorkspaceDatabase,
} from "../db/recording-database.test-utils";
import { PaymentProviders } from "../features/checkout/backend/payment/payment-provider";
import type { ProviderPaymentFinalizationService } from "../features/checkout/backend/payment/provider-payment-finalization.service";
import {
  forbidCheckoutNetwork,
  withNexiCredentials,
} from "../features/checkout/checkout-payment-host.test-utils";
import { getProviderRuntime } from "../features/checkout/checkout-payment-runtime";
import { containerPaymentChannel } from "../features/checkout/container-payment-channel";
import { ServerAnalytics } from "../shared/backend/analytics/server-analytics.service";
import { collectQueuePublications } from "../shared/backend/queue/collected-queue-publisher";
import type {
  QueuePublication,
  QueuePublisher,
} from "../shared/backend/queue/queue-publisher";
import { CacheInvalidation } from "../shared/cache-invalidation";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "../shared/preview-external-providers";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../shared/preview-runtime.test-utils";
import { WorkerPaymentProviders } from "./payment-provider";
import { PreviewPaymentFinalizationProviders } from "./preview-payment-finalization";
import { PreviewReservationHoldCleanup } from "./reservation-hold-cleanup";
import {
  PreviewPaymentFinalization,
  type ReservationHoldCleanupOverServices,
} from "./reservation-hold-cleanup.test-utils";

forbidCheckoutNetwork();

const disabledFinalizationFailure = {
  _tag: "ConfigError",
  cause: {
    _tag: "SourceError",
    message:
      'Preview external provider "paymentFinalization" is disabled for this runtime.',
  },
};

const disabledCheckoutFailure = {
  _tag: "ConfigError",
  cause: {
    _tag: "SourceError",
    message:
      'Preview external provider "checkoutPayment" is disabled for this runtime.',
  },
};

const syntheticCustomer = {
  name: "Synthetic Customer",
  email: testEmailAddress("delivered+preview-worker-finalization"),
};

const sessionInput = {
  amount: { value: 29_000, exponent: 2, currency: "CZK" as const },
  customer: syntheticCustomer,
  locale: "en-US" as const,
  correlationId: "preview-worker-no-session",
  notificationUrl:
    "https://deskohub-synthetic-1878.vercel.app/api/preview-payments/mock-payment",
  resultUrl:
    "https://deskohub-synthetic-1878.vercel.app/en-US/checkout/pay/return/order-1",
  cancelUrl:
    "https://deskohub-synthetic-1878.vercel.app/en-US/checkout/pay/return/order-1?cancelled=1",
};

const refusedFinalizationHosts = (): readonly {
  readonly label: string;
  readonly settings: Settings;
  readonly providers: Layer.Layer<PreviewExternalProviders>;
}[] => {
  const workerRuntime = runtimeFor(1878, "tasks-worker");
  const apiRuntime = runtimeFor(1878, "api");
  const schedulerRuntime = runtimeFor(1878, "scheduler-worker");
  const siblingWorker = runtimeFor(18780, "tasks-worker");
  const redeployedWorker = runtimeFor(1878, "tasks-worker");
  redeployedWorker.input.expected.deploymentId = "dpl_Redeployed1878";
  redeployedWorker.input.env.WORKSPACE_PREVIEW_DEPLOYMENT_ID =
    "dpl_Redeployed1878";

  const workerSettings = runtimeSettingsFor(workerRuntime);
  const workerBinding = bindingFor(workerRuntime);
  const apiSettings = runtimeSettingsFor(apiRuntime);
  const apiBinding = bindingFor(apiRuntime);
  const validWorker = previewExternalProviders({
    binding: workerBinding,
    role: "tasks-worker",
    paymentFinalization: "mock",
  });

  return [
    {
      label: "tasks-worker without paymentFinalization opt-in",
      settings: workerSettings,
      providers: previewExternalProviders({
        binding: workerBinding,
        role: "tasks-worker",
      }),
    },
    {
      label: "api with checkoutPayment: mock",
      settings: apiSettings,
      providers: previewExternalProviders({
        binding: apiBinding,
        role: "api",
        checkoutPayment: "mock",
      }),
    },
    {
      label: "api with untyped paymentFinalization: mock",
      settings: apiSettings,
      providers: Reflect.apply(previewExternalProviders, undefined, [
        {
          binding: apiBinding,
          role: "api",
          paymentFinalization: "mock",
        },
      ]),
    },
    {
      label: "tasks-worker with checkoutPayment: mock",
      settings: workerSettings,
      providers: Reflect.apply(previewExternalProviders, undefined, [
        {
          binding: workerBinding,
          role: "tasks-worker",
          checkoutPayment: "mock",
        },
      ]),
    },
    {
      label: "tasks-worker with both checkoutPayment and paymentFinalization",
      settings: workerSettings,
      providers: Reflect.apply(previewExternalProviders, undefined, [
        {
          binding: workerBinding,
          role: "tasks-worker",
          checkoutPayment: "mock",
          paymentFinalization: "mock",
        },
      ]),
    },
    {
      label: "scheduler-worker with paymentFinalization: mock",
      settings: runtimeSettingsFor(schedulerRuntime),
      providers: Reflect.apply(previewExternalProviders, undefined, [
        {
          binding: bindingFor(schedulerRuntime),
          role: "scheduler-worker",
          paymentFinalization: "mock",
        },
      ]),
    },
    {
      label: "mismatched sibling PR settings",
      settings: runtimeSettingsFor(siblingWorker),
      providers: validWorker,
    },
    {
      label: "mismatched api role settings",
      settings: apiSettings,
      providers: validWorker,
    },
    {
      label: "redeployed deployment id",
      settings: runtimeSettingsFor(redeployedWorker),
      providers: validWorker,
    },
    {
      label: "mismatched database url",
      settings: {
        ...workerSettings,
        DATABASE_URL: runtimeSettingsFor(siblingWorker).DATABASE_URL,
      },
      providers: validWorker,
    },
    {
      label: "production stage",
      settings: {
        ...workerSettings,
        WORKSPACE_DEPLOYMENT_STAGE: "production",
      },
      providers: validWorker,
    },
    {
      label: "sandbox stage",
      settings: {
        ...workerSettings,
        WORKSPACE_DEPLOYMENT_STAGE: "sandbox",
      },
      providers: validWorker,
    },
    {
      label: "undefined preview providers",
      settings: workerSettings,
      providers: previewExternalProviders(undefined),
    },
    {
      label: "forged PreviewExternalProviders object",
      settings: workerSettings,
      providers: Reflect.apply(Layer.succeed, undefined, [
        PreviewExternalProviders,
        {},
      ]),
    },
  ];
};

test("worker preview finalization layer types require explicit host services including PreviewExternalProviders", () => {
  expectTypeOf<
    Layer.Services<typeof PreviewPaymentFinalizationProviders>
  >().toEqualTypeOf<PreviewExternalProviders | WorkspaceDatabase>();
  expectTypeOf<
    Layer.Error<typeof PreviewPaymentFinalizationProviders>
  >().toEqualTypeOf<Config.ConfigError>();

  expectTypeOf<
    Layer.Services<typeof PreviewPaymentFinalization>
  >().toEqualTypeOf<
    | PreviewExternalProviders
    | WorkspaceDatabase
    | ServerAnalytics
    | QueuePublisher
  >();
  expectTypeOf<
    Layer.Error<typeof PreviewPaymentFinalization>
  >().toEqualTypeOf<Config.ConfigError>();

  expectTypeOf<
    Layer.Services<typeof PreviewReservationHoldCleanup>
  >().toEqualTypeOf<
    | WorkspaceDatabase
    | WorkspaceDatabaseAdvisoryLock
    | DotyposService
    | ServerAnalytics
    | CacheInvalidation
    | QueuePublisher
    | PreviewExternalProviders
  >();
  expectTypeOf<
    Layer.Error<typeof PreviewReservationHoldCleanup>
  >().toEqualTypeOf<Config.ConfigError>();

  expectTypeOf<
    Layer.Services<typeof ReservationHoldCleanupOverServices>
  >().toEqualTypeOf<
    | WorkspaceDatabase
    | WorkspaceDatabaseAdvisoryLock
    | DotyposService
    | ServerAnalytics
    | CacheInvalidation
    | ProviderPaymentFinalizationService
  >();
  expectTypeOf<
    Layer.Error<typeof ReservationHoldCleanupOverServices>
  >().toEqualTypeOf<never>();
});

test("verified tasks-worker provides verification-only mock lookup and refuses checkout, session creation, and Nexi", async () => {
  const workerRuntime = runtimeFor(1878, "tasks-worker");
  const database = await makeRecordingWorkspaceDatabase();
  const host = Layer.mergeAll(
    previewExternalProviders({
      binding: bindingFor(workerRuntime),
      role: "tasks-worker",
      paymentFinalization: "mock",
    }),
    database.layer,
    configured(withNexiCredentials(runtimeSettingsFor(workerRuntime)))
  );

  // Worker opt-in never opens API checkout selection or WorkerPaymentProviders.
  expect(
    await getProviderRuntime(containerPaymentChannel.provider).pipe(
      Effect.provide(host),
      Effect.result,
      Effect.runPromise
    )
  ).toMatchObject({
    _tag: "Failure",
    failure: disabledCheckoutFailure,
  });
  expect(
    await Effect.service(PaymentProviders).pipe(
      Effect.provide(WorkerPaymentProviders.pipe(Layer.provide(host))),
      Effect.result,
      Effect.runPromise
    )
  ).toMatchObject({
    _tag: "Failure",
    failure: disabledCheckoutFailure,
  });

  const providers = await Effect.service(PaymentProviders).pipe(
    Effect.provide(
      PreviewPaymentFinalizationProviders.pipe(Layer.provide(host))
    ),
    Effect.runPromise
  );
  expect(providers.activeProviders).toEqual(["mock"]);
  expect(database.statements).toHaveLength(0);

  // Checkout provider selection and session creation are refused without DB writes.
  expect(
    await providers
      .selectForCustomer(syntheticCustomer)
      .pipe(Effect.flip, Effect.runPromise)
  ).toMatchObject({
    _tag: "CheckoutError",
    code: "checkout_failed",
  });
  expect(
    await providers
      .forAttempt("mock")
      .prepareSession(sessionInput)
      .pipe(Effect.flip, Effect.runPromise)
  ).toMatchObject({
    _tag: "CheckoutError",
    code: "checkout_failed",
  });

  // Nexi remains completely unavailable even with Nexi credentials configured.
  const nexi = providers.forAttempt("nexi");
  const unavailable = {
    _tag: "PaymentProviderError",
    message: "Nexi is unavailable on an installed preview.",
  };
  expect(
    await nexi.prepareSession(sessionInput).pipe(Effect.flip, Effect.runPromise)
  ).toMatchObject({
    _tag: "CheckoutError",
    code: "checkout_failed",
  });
  expect(
    await nexi
      .lookup({
        providerOrderId: "nexi-order-1",
        correlationId: "corr-1",
      })
      .pipe(Effect.flip, Effect.runPromise)
  ).toMatchObject(unavailable);
  expect(
    await nexi
      .verify({
        providerOrderId: "nexi-order-1",
        correlationId: "corr-1",
        amount: { value: 29_000, exponent: 2, currency: "CZK" },
        securityToken: "synthetic-token",
      })
      .pipe(Effect.flip, Effect.runPromise)
  ).toMatchObject(unavailable);
  expect(database.statements).toHaveLength(0);

  // Mock lookup queries mock_payment_sessions in this host's database.
  const missing = await providers
    .forAttempt("mock")
    .lookup({
      providerOrderId: "mock-00000000-0000-0000-0000-000000000001",
      correlationId: "corr-1",
    })
    .pipe(Effect.flip, Effect.runPromise);
  expect(missing).toMatchObject({
    _tag: "PaymentProviderError",
    notFound: true,
  });
  expect(database.statements).toHaveLength(1);
  expect(database.statements[0]?.sql).toContain("mock_payment_sessions");
});

test("missing, omitted, mismatched, wrong-role, wrong-stage, or forged worker contexts fail closed before any DB or provider work", async () => {
  const publications: QueuePublication[] = [];
  const analyticsCaptured: unknown[] = [];
  const invalidated: unknown[] = [];
  const unusedDotypos = DotyposServiceMock({});
  const unusedAnalytics = Layer.succeed(ServerAnalytics, {
    capture: (event) =>
      Effect.sync(() => {
        analyticsCaptured.push(event);
      }),
  });
  const unusedCache = Layer.succeed(CacheInvalidation, {
    invalidate: (tags) =>
      Effect.sync(() => {
        invalidated.push([...tags]);
      }),
  });
  const advisoryLock = makeRecordingAdvisoryLock();

  const refused = {
    _tag: "Failure",
    failure: disabledFinalizationFailure,
  };

  for (const { settings, providers } of refusedFinalizationHosts()) {
    const baseHost = Layer.mergeAll(
      providers,
      unusedWorkspaceDatabase,
      advisoryLock.layer,
      unusedDotypos,
      unusedAnalytics,
      unusedCache,
      collectQueuePublications(publications),
      configured(withNexiCredentials(settings))
    );

    expect(
      await Effect.scoped(
        Layer.build(PreviewPaymentFinalizationProviders)
      ).pipe(Effect.provide(baseHost), Effect.result, Effect.runPromise)
    ).toMatchObject(refused);
    expect(
      await Effect.scoped(Layer.build(PreviewPaymentFinalization)).pipe(
        Effect.provide(baseHost),
        Effect.result,
        Effect.runPromise
      )
    ).toMatchObject(refused);
    expect(
      await Effect.scoped(Layer.build(PreviewReservationHoldCleanup)).pipe(
        Effect.provide(baseHost),
        Effect.result,
        Effect.runPromise
      )
    ).toMatchObject(refused);
  }

  // Omitting PreviewExternalProviders entirely (untyped runtime call) also fails closed.
  const withoutCapability = Layer.mergeAll(
    unusedWorkspaceDatabase,
    advisoryLock.layer,
    unusedDotypos,
    unusedAnalytics,
    unusedCache,
    collectQueuePublications(publications),
    configured(
      withNexiCredentials(runtimeSettingsFor(runtimeFor(1878, "tasks-worker")))
    )
  );
  const missingResult = await Reflect.apply(Effect.runPromise, undefined, [
    Effect.result(
      Effect.provide(
        Effect.scoped(Layer.build(PreviewReservationHoldCleanup)),
        withoutCapability
      )
    ),
  ]);
  expect(missingResult).toMatchObject(refused);

  expect(publications).toEqual([]);
  expect(analyticsCaptured).toEqual([]);
  expect(invalidated).toEqual([]);
});

test("two tasks-worker hosts sharing one MemoMap stay isolated to their own database", async () => {
  const alphaRuntime = runtimeFor(1878, "tasks-worker");
  const betaRuntime = runtimeFor(18780, "tasks-worker");
  const alphaDb = await makeRecordingWorkspaceDatabase();
  const betaDb = await makeRecordingWorkspaceDatabase();

  const alphaLayer = PreviewPaymentFinalizationProviders.pipe(
    Layer.provide(
      Layer.mergeAll(
        previewExternalProviders({
          binding: bindingFor(alphaRuntime),
          role: "tasks-worker",
          paymentFinalization: "mock",
        }),
        alphaDb.layer,
        configured(runtimeSettingsFor(alphaRuntime))
      )
    )
  );
  const betaLayer = PreviewPaymentFinalizationProviders.pipe(
    Layer.provide(
      Layer.mergeAll(
        previewExternalProviders({
          binding: bindingFor(betaRuntime),
          role: "tasks-worker",
          paymentFinalization: "mock",
        }),
        betaDb.layer,
        configured(runtimeSettingsFor(betaRuntime))
      )
    )
  );

  await Effect.scoped(
    Effect.gen(function* () {
      const memoMap = yield* Layer.makeMemoMap;
      const scope = yield* Effect.scope;
      const alphaContext = yield* Layer.buildWithMemoMap(
        alphaLayer,
        memoMap,
        scope
      );
      const betaContext = yield* Layer.buildWithMemoMap(
        betaLayer,
        memoMap,
        scope
      );
      const alphaProviders = Context.get(alphaContext, PaymentProviders);
      const betaProviders = Context.get(betaContext, PaymentProviders);

      yield* alphaProviders
        .forAttempt("mock")
        .lookup({
          providerOrderId: "mock-00000000-0000-0000-0000-000000000011",
          correlationId: "shared-corr",
        })
        .pipe(Effect.ignore);
      expect(alphaDb.statements).toHaveLength(1);
      expect(betaDb.statements).toHaveLength(0);

      yield* betaProviders
        .forAttempt("mock")
        .lookup({
          providerOrderId: "mock-00000000-0000-0000-0000-000000000011",
          correlationId: "shared-corr",
        })
        .pipe(Effect.ignore);
      expect(alphaDb.statements).toHaveLength(1);
      expect(betaDb.statements).toHaveLength(1);
    })
  ).pipe(Effect.runPromise);
});
