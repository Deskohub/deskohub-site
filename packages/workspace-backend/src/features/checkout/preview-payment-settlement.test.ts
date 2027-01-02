import { expect, test } from "bun:test";
import { DotyposService } from "@deskohub/dotypos";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { MockPaymentWebhookRefused } from "@deskohub/workspace-rpc";
import { Effect, Exit, Fiber, Layer } from "effect";
import { TestClock } from "effect/testing";
import { makeRecordingAdvisoryLock } from "../../db/postgres-advisory-lock.test-utils";
import { unusedWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { StandaloneHostFeatureFlagSources } from "../../features/feature-flags/backend/standalone-feature-flag-sources";
import {
  disabledDotyposFailure,
  dotyposEnvironment,
} from "../../shared/backend/config/dotypos.config.test-utils";
import { collectQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import {
  QueueMessageSendError,
  type QueuePublication,
  QueuePublisher,
} from "../../shared/backend/queue/queue-publisher";
import { configurationSourceError } from "../../shared/env/inherited-configuration";
import {
  type PreviewExternalProviders,
  previewExternalProviders,
} from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import {
  bindingFor,
  configured,
  observingConfig,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
import { paymentAnalytics } from "./backend/analytics/captured-payment-analytics";
import { OrderPaymentHandlers } from "./backend/payment/order-payment-handlers.service";
import { PaymentProviders } from "./backend/payment/payment-provider";
import {
  disabledCheckoutPaymentFailure,
  forbidCheckoutNetwork,
  refusedCheckoutProviders,
  withNexiCredentials,
} from "./checkout-payment-host.test-utils";
import { paymentSettlementRuntime } from "./checkout-payment-runtime";
import { processMockPaymentWebhookRpc } from "./mock-payment-rpc";
import { processNexiWebhookRpc } from "./nexi-webhook-rpc";

forbidCheckoutNetwork();

const dependencies = Layer.mergeAll(
  unusedWorkspaceDatabase,
  makeRecordingAdvisoryLock().layer,
  StandaloneHostFeatureFlagSources
);

const settlement = (provider: "nexi" | "mock") =>
  paymentSettlementRuntime({ provider, analytics: paymentAnalytics([]) });

const settlementOn = (
  provider: "nexi" | "mock",
  settings: Settings,
  providers:
    | Layer.Layer<PreviewExternalProviders>
    | Layer.Layer<never> = Layer.empty
) =>
  Effect.service(OrderPaymentHandlers).pipe(
    Effect.provide(
      settlement(provider).pipe(
        Layer.provide(
          Layer.mergeAll(
            dependencies,
            collectQueuePublications([]),
            providers,
            configured(settings)
          )
        )
      )
    ),
    Effect.result,
    Effect.runPromise
  );

const api = runtimeFor(1878, "api");
const apiSettings = runtimeSettingsFor(api);
const installed = {
  binding: bindingFor(api),
  role: "api",
  checkoutPayment: "mock",
} as const;
const withOrdinaryProviders = (settings: Settings) => ({
  ...dotyposEnvironment,
  ...withNexiCredentials(settings),
});

test("settlement refuses missing Dotypos even after an ordinary host has loaded its own credentials", async () => {
  const ordinary = { WORKSPACE_DEPLOYMENT_STAGE: "production" };
  expect(await settlementOn("nexi", ordinary)).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "ConfigError" },
  });
  expect(
    await settlementOn("nexi", withOrdinaryProviders(ordinary))
  ).toMatchObject({ _tag: "Success" });
  const omittedDotypos = previewExternalProviders(installed);
  for (const settings of [apiSettings, withOrdinaryProviders(apiSettings)]) {
    expect(await settlementOn("mock", settings, omittedDotypos)).toMatchObject({
      _tag: "Failure",
      failure: disabledDotyposFailure,
    });
    const refused = await Effect.runPromise(
      Effect.flip(
        processMockPaymentWebhookRpc({
          notification: {
            eventId: "evt-omitted-dotypos",
            paymentId: "mock-01a24fb1-f37f-75c0-a1e4-8189ed2a1111",
            token: "0".repeat(64),
          },
        }).pipe(
          Effect.provide(
            Layer.mergeAll(
              dependencies,
              collectQueuePublications([]),
              omittedDotypos,
              configured(settings)
            )
          )
        )
      )
    );
    expect(refused).toBeInstanceOf(MockPaymentWebhookRefused);
    expect(refused).toMatchObject({
      failure: "transition_failed",
      analytics: [],
    });
  }
});

test("invalid preview providers cannot use the ordinary payment or reservation service", async () => {
  const ambientSettings = withOrdinaryProviders(apiSettings);
  const failingDotypos = previewExternalProviders({
    ...installed,
    dotypos: Layer.effect(
      DotyposService,
      Effect.fail(configurationSourceError("Dotypos unavailable"))
    ),
  });
  const nonObjectDotypos = previewExternalProviders({
    ...installed,
    dotypos: Reflect.apply(Layer.succeed, undefined, [
      DotyposService,
      undefined,
    ]),
  });
  const nonLayerDotypos = Reflect.apply(previewExternalProviders, undefined, [
    {
      ...installed,
      dotypos: {},
    },
  ]);

  expect(
    await settlementOn("mock", ambientSettings, failingDotypos)
  ).toMatchObject({
    _tag: "Failure",
    failure: disabledDotyposFailure,
  });
  expect(
    await settlementOn("mock", ambientSettings, nonObjectDotypos)
  ).toMatchObject({
    _tag: "Failure",
    failure: disabledDotyposFailure,
  });
  expect(
    await settlementOn("mock", ambientSettings, nonLayerDotypos)
  ).toMatchObject({
    _tag: "Failure",
    failure: disabledCheckoutPaymentFailure,
  });
});
test.each(refusedCheckoutProviders())(
  "settlement declines a stale or untrusted preview for both providers %#",
  async ({ settings, providers }) => {
    for (const mode of ["mock", "nexi"] as const) {
      expect(
        await settlementOn(mode, withOrdinaryProviders(settings), providers)
      ).toMatchObject({
        _tag: "Failure",
        failure: disabledCheckoutPaymentFailure,
      });
    }
  }
);

test("a valid mock preview refuses Nexi settlement", async () => {
  const ambientSettings = withOrdinaryProviders(apiSettings);
  const validPreview = previewExternalProviders({
    ...installed,
    dotypos: makePreviewHarness("valid-no-nexi").dotypos,
  });
  expect(
    await settlementOn("nexi", ambientSettings, validPreview)
  ).toMatchObject({
    _tag: "Failure",
    failure: {
      _tag: "ConfigError",
      cause: {
        _tag: "SourceError",
        message: "The requested payment mode is unavailable on this preview.",
      },
    },
  });
  const nexiWebhookExit = await Effect.runPromiseExit(
    processNexiWebhookRpc({ notification: {} }).pipe(
      Effect.provide(
        Layer.mergeAll(
          dependencies,
          collectQueuePublications([]),
          validPreview,
          configured(ambientSettings)
        )
      )
    )
  );
  expect(Exit.isFailure(nexiWebhookExit)).toBe(true);
});

test("installed webhooks check the stage and payload without looking up ordinary credentials", async () => {
  const runtime = runtimeFor(1878, "api");
  const installedConfig = observingConfig(runtimeSettingsFor(runtime));
  const installedProviders = previewExternalProviders({
    binding: bindingFor(runtime),
    role: "api",
    checkoutPayment: "mock",
    dotypos: makePreviewHarness("webhook-parse").dotypos,
  });
  const parseFailure = await Effect.runPromise(
    Effect.flip(processMockPaymentWebhookRpc({ notification: {} })).pipe(
      Effect.provide(
        Layer.mergeAll(
          dependencies,
          collectQueuePublications([]),
          installedProviders,
          installedConfig.layer
        )
      )
    )
  );
  expect(parseFailure).toBeInstanceOf(MockPaymentWebhookRefused);
  expect(parseFailure).toMatchObject({
    failure: "parse_failed",
    analytics: [],
  });
  expect(
    [...installedConfig.observedConfigKeys].filter((key) =>
      key.startsWith("DOTYPOS_")
    )
  ).toEqual([]);

  const wrongStageFailure = await Effect.runPromise(
    Effect.flip(processMockPaymentWebhookRpc({ notification: {} })).pipe(
      Effect.provide(
        Layer.mergeAll(
          dependencies,
          collectQueuePublications([]),
          installedProviders,
          configured({
            ...runtimeSettingsFor(runtime),
            WORKSPACE_DEPLOYMENT_STAGE: "production",
          })
        )
      )
    )
  );
  expect(wrongStageFailure).toBeInstanceOf(MockPaymentWebhookRefused);
  expect(wrongStageFailure).toMatchObject({
    failure: "inactive_provider",
    analytics: [],
  });
});
test("ordinary mock hosts keep both providers when Dotypos is set up", async () => {
  const ordinaryMockWithDotypos = await Effect.runPromise(
    Effect.service(PaymentProviders).pipe(
      Effect.map((providers) => providers.activeProviders),
      Effect.provide(
        settlement("mock").pipe(
          Layer.provideMerge(
            Layer.mergeAll(
              dependencies,
              collectQueuePublications([]),
              configured(
                withOrdinaryProviders({
                  WORKSPACE_DEPLOYMENT_STAGE: "preview",
                })
              )
            )
          )
        )
      )
    )
  );
  expect(ordinaryMockWithDotypos).toEqual(["nexi", "mock"]);
});
test.each(["preview", "sandbox"] as const)(
  "standalone %s mock settlement retries a transient queue failure without Dotypos",
  async (stage) => {
    const reservationOrderId = orderIdSchema.make(
      "01a24fb1-f37f-75c0-a1e4-8189ed2a94ca"
    );
    let attempts = 0;
    const published: QueuePublication[] = [];
    const flakyPublisher = Layer.succeed(QueuePublisher, {
      publish: (publication) =>
        Effect.suspend(() => {
          attempts += 1;
          if (attempts === 1) {
            return Effect.fail(
              new QueueMessageSendError({ topic: publication.topic })
            );
          }
          published.push(publication);
          return Effect.succeed("published" as const);
        }),
    });

    await Effect.runPromise(
      Effect.gen(function* () {
        const handlers = yield* OrderPaymentHandlers;
        const fiber = yield* Effect.forkChild(
          handlers.byKind.reservation?.fulfill(reservationOrderId) ??
            Effect.void
        );
        yield* TestClock.adjust("1 second");
        yield* Fiber.join(fiber);
      }).pipe(
        Effect.provide(
          settlement("mock").pipe(
            Layer.provideMerge(
              Layer.mergeAll(
                dependencies,
                flakyPublisher,
                configured({ WORKSPACE_DEPLOYMENT_STAGE: stage }),
                TestClock.layer()
              )
            )
          )
        )
      )
    );

    expect(attempts).toBe(2);
    expect(published.map((p) => p.topic)).toEqual([
      "workspace-paid-fulfillment",
    ]);
  }
);
