import { expect, test } from "bun:test";
import {
  MockPaymentUnavailable,
  MockPaymentWebhookRefused,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import {
  makeRecordingWorkspaceDatabase,
  unusedWorkspaceDatabase,
} from "../../db/recording-database.test-utils";
import { StandaloneHostFeatureFlagSources } from "../../features/feature-flags/backend/standalone-feature-flag-sources";
import { collectQueuePublications } from "../../shared/backend/queue/collected-queue-publisher";
import {
  type PreviewExternalProviders,
  previewExternalProviders,
} from "../../shared/preview-external-providers";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
import {
  forbidCheckoutNetwork,
  refusedCheckoutProviders,
  withNexiCredentials,
} from "./checkout-payment-host.test-utils";
import {
  authorizeMockPaymentRpc,
  decideMockPaymentRpc,
  processMockPaymentWebhookRpc,
} from "./mock-payment-rpc";

forbidCheckoutNetwork();

const paymentId = "mock-01a24fb1-f37f-75c0-a1e4-8189ed2a94ca";
const capabilityToken = "a".repeat(64);
const capability = { paymentId, token: capabilityToken };
const notification = {
  eventId: "synthetic-mock-webhook-event",
  paymentId,
  token: capabilityToken,
};

const extraRefusedPreviewCases = (): readonly {
  readonly settings: Settings;
  readonly providers: Layer.Layer<PreviewExternalProviders>;
}[] => {
  const apiRuntime = runtimeFor(1878, "api");
  const apiSettings = runtimeSettingsFor(apiRuntime);
  const apiBinding = bindingFor(apiRuntime);
  const schedulerRuntime = runtimeFor(1878, "scheduler-worker");
  const schedulerBinding = bindingFor(schedulerRuntime);
  const inheritedCheckoutPayment = Object.assign(
    Object.create({ checkoutPayment: "mock" }),
    { binding: apiBinding, role: "api" }
  );

  return [
    {
      settings: runtimeSettingsFor(schedulerRuntime),
      providers: Reflect.apply(previewExternalProviders, undefined, [
        {
          binding: schedulerBinding,
          role: "scheduler-worker",
          checkoutPayment: "mock",
        },
      ]),
    },
    {
      settings: apiSettings,
      providers: previewExternalProviders({
        binding: new Uint8Array([1, 2, 3]),
        role: "api",
        checkoutPayment: "mock",
      }),
    },
    {
      settings: apiSettings,
      providers: Reflect.apply(previewExternalProviders, undefined, [
        inheritedCheckoutPayment,
      ]),
    },
    {
      settings: {
        ...apiSettings,
        WORKSPACE_DEPLOYMENT_STAGE: "sandbox",
      },
      providers: previewExternalProviders({
        binding: apiBinding,
        role: "api",
        checkoutPayment: "mock",
      }),
    },
  ];
};

const checkInactiveHost = async (
  config: Layer.Layer<never>,
  providers?: Layer.Layer<PreviewExternalProviders>
) => {
  const publications: Parameters<typeof collectQueuePublications>[0] = [];
  const host = Layer.mergeAll(
    unusedWorkspaceDatabase,
    config,
    providers ?? Layer.empty,
    Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
    collectQueuePublications(publications),
    StandaloneHostFeatureFlagSources
  );
  const [authorized, decided, failure] = await Effect.runPromise(
    Effect.all([
      authorizeMockPaymentRpc(capability),
      decideMockPaymentRpc({ ...capability, decision: "approved" }),
      Effect.flip(processMockPaymentWebhookRpc({ notification })),
    ]).pipe(Effect.provide(host))
  );
  expect(authorized).toBe(false);
  expect(decided).toEqual({});
  expect(failure).toBeInstanceOf(MockPaymentWebhookRefused);
  expect(failure).toMatchObject({
    failure: "inactive_provider",
    analytics: [],
  });
  expect(failure.eventId).toBeUndefined();
  expect(failure.orderId).toBeUndefined();
  expect(JSON.stringify(failure)).not.toContain("checkoutPayment");
  expect(JSON.stringify(failure)).not.toContain("Preview external provider");
  expect(publications).toEqual([]);
};

test("a missing or mismatched installation refuses all mock payment RPCs before database access", async () => {
  for (const { settings, providers } of [
    ...refusedCheckoutProviders(),
    ...extraRefusedPreviewCases(),
  ]) {
    await checkInactiveHost(
      configured(withNexiCredentials(settings)),
      providers
    );
  }
});

test("ordinary hosts need a readable test stage for every mock payment RPC", async () => {
  for (const stage of [
    "production",
    "development",
    "Preview ",
    "",
    undefined,
  ]) {
    await checkInactiveHost(
      configured(
        stage === undefined ? {} : { WORKSPACE_DEPLOYMENT_STAGE: stage }
      )
    );
  }
  await checkInactiveHost(
    ConfigProvider.layer(
      ConfigProvider.make(() =>
        Effect.fail(
          new ConfigProvider.SourceError({ message: "Unreadable settings" })
        )
      )
    )
  );
});

test("concurrent payment hosts keep database errors private and refuse disabled payment providers", async () => {
  const runtime = runtimeFor(1878, "api");
  const permitted = async (
    settings: Settings,
    providers?: Layer.Layer<PreviewExternalProviders>
  ) => {
    const database = await makeRecordingWorkspaceDatabase();
    database.failNextQueriesWith(new Error("synthetic-database-failure"), 2);
    const results = await Effect.runPromise(
      Effect.all([
        Effect.flip(authorizeMockPaymentRpc(capability)),
        Effect.flip(
          decideMockPaymentRpc({ ...capability, decision: "approved" })
        ),
      ]).pipe(
        Effect.provide(
          Layer.mergeAll(
            providers ?? Layer.empty,
            database.layer,
            configured(settings)
          )
        )
      )
    );
    for (const failure of results) {
      expect(failure).toBeInstanceOf(MockPaymentUnavailable);
      expect(JSON.stringify(failure)).not.toContain(
        "synthetic-database-failure"
      );
    }
  };
  const sibling = runtimeFor(18780, "api");
  const worker = runtimeFor(1878, "tasks-worker");
  await Promise.all([
    permitted(
      runtimeSettingsFor(runtime),
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
        checkoutPayment: "mock",
      })
    ),
    checkInactiveHost(
      configured(runtimeSettingsFor(sibling)),
      previewExternalProviders({ binding: bindingFor(sibling), role: "api" })
    ),
    checkInactiveHost(
      configured(runtimeSettingsFor(worker)),
      previewExternalProviders({
        binding: bindingFor(worker),
        role: "tasks-worker",
      })
    ),
    permitted({ WORKSPACE_DEPLOYMENT_STAGE: "sandbox" }),
    permitted({ WORKSPACE_DEPLOYMENT_STAGE: "preview" }),
    checkInactiveHost(configured({ WORKSPACE_DEPLOYMENT_STAGE: "production" })),
  ]);
});
