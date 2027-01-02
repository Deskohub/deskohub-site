import { afterEach, beforeEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { DotyposService } from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { GoogleCalendarServiceMock } from "@deskohub/google-calendar/backend/service.mock";
import { testEmailAddress } from "@deskohub/test-email";
import { Context, Effect, Exit, Layer } from "effect";
import type { WorkspaceDatabase } from "../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import type { QueuePublisher } from "../../shared/backend/queue/queue-publisher";
import {
  CalendarResourceConfig,
  salesCalendarIdSchema,
  workspaceLimitationsCalendarIdSchema,
} from "../../shared/calendar-resource-config";
import {
  type PreviewExternalProviders,
  previewExternalProviders,
} from "../../shared/preview-external-providers";
import {
  bindingFor,
  configured,
  type Runtime,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
import { StandaloneBackendHost } from "../../standalone-backend-host";
import type { HostFeatureFlagSources } from "../feature-flags/backend/host-feature-flag-sources";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { CheckoutStatusService } from "./backend/checkout/checkout-status.service";
import { PaymentProviders } from "./backend/payment/payment-provider";
import { ContainerCheckoutStatus } from "./checkout-status-container";

type Allowed =
  | WorkspaceDatabase
  | WorkspaceDatabaseAdvisoryLock
  | QueuePublisher
  | HostFeatureFlagSources
  | ReviewAccounts;

const onlyAllowed: [Layer.Services<typeof ContainerCheckoutStatus>] extends [
  Allowed,
]
  ? true
  : false = true;

test("importing the container status layer builds nothing", () => {
  expect(onlyAllowed).toBe(true);
  expect(Layer.isLayer(ContainerCheckoutStatus)).toBe(true);
  const provided: Layer.Layer<CheckoutStatusService, unknown, unknown> =
    ContainerCheckoutStatus;
  expect(provided).toBe(ContainerCheckoutStatus);
});

const keyMaterial = (seed: string) =>
  `v1:${createHash("sha256").update(seed).digest("base64url")}`;

const ordinaryStatusSettings: Settings = {
  WORKSPACE_DEPLOYMENT_STAGE: "production",
  // The host supplies WorkspaceDatabase. Even the analytics dependencies
  // must be buildable without a second, process-wide connection.
  CHECKOUT_PAY_STATE_KEYS: keyMaterial("pay-state"),
  ACCOUNTING_DOCUMENT_SNAPSHOT_ACTIVE_KEY_ID: "v1",
  ACCOUNTING_DOCUMENT_SNAPSHOT_KEYS: keyMaterial("accounting"),
  DOTYPOS_API_URL: "https://dotypos.invalid",
  DOTYPOS_BRANCH_ID: "synthetic-branch",
  DOTYPOS_CLIENT_ID: "synthetic-client",
  DOTYPOS_CLIENT_SECRET: "synthetic-secret",
  DOTYPOS_CLOUD_ID: "synthetic-cloud",
  DOTYPOS_EMPLOYEE_ID: "synthetic-employee",
  DOTYPOS_REFRESH_TOKEN: "synthetic-refresh-token",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: testEmailAddress("status-calendar"),
  GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-private-key",
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "ordinary-limitations-calendar",
  GOOGLE_CALENDAR_SALES_ID: "ordinary-sales-calendar",
};

const settingsFor = (runtime: Runtime): Settings => ({
  ...ordinaryStatusSettings,
  ...runtimeSettingsFor(runtime),
});

const previewDeps = () => ({
  dotypos: Layer.succeed(DotyposService, makeInMemoryDotypos().service),
  calendarResources: Layer.succeed(CalendarResourceConfig, {
    workspaceLimitationsCalendarId: workspaceLimitationsCalendarIdSchema.make(
      "preview-limitations"
    ),
    salesCalendarId: salesCalendarIdSchema.make("preview-sales"),
  }),
  calendar: GoogleCalendarServiceMock({}),
});

const buildStatus = async (
  settings: Settings,
  providers: Layer.Layer<PreviewExternalProviders> | undefined,
  databaseLayer?: Layer.Layer<WorkspaceDatabase>
) => {
  const db = databaseLayer ?? (await makeRecordingWorkspaceDatabase()).layer;
  const required = Layer.mergeAll(
    db,
    Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
    Layer.mock(ReviewAccounts)({}),
    StandaloneBackendHost,
    providers ?? Layer.empty,
    configured(settings)
  );
  return Effect.scoped(
    Layer.build(ContainerCheckoutStatus).pipe(
      Effect.map((built) => ({
        hasStatus: Context.getOption(built, CheckoutStatusService)._tag,
        providers: Context.get(built, PaymentProviders),
      }))
    )
  ).pipe(Effect.provide(required), Effect.result, Effect.runPromise);
};

let globalFetch: ReturnType<typeof spyOn>;
beforeEach(() => {
  globalFetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      () => Promise.reject(new Error("the global fetch must stay unused")),
      { preconnect: globalThis.fetch.preconnect }
    )
  );
});
afterEach(() => {
  expect(globalFetch).not.toHaveBeenCalled();
  globalFetch.mockRestore();
});

test("checkout status uses the verified API payment setting and keeps the ordinary Nexi default", async () => {
  const runtime = runtimeFor(1878, "api");
  const syntheticCustomer = {
    name: "Synthetic Customer",
    email: testEmailAddress("delivered+status-container"),
  };

  // Ordinary runtime (no PreviewExternalProviders): Nexi-only default.
  const ordinary = await buildStatus(ordinaryStatusSettings, undefined);
  expect(ordinary._tag).toBe("Success");
  if (ordinary._tag === "Success") {
    expect(ordinary.success.hasStatus).toBe("Some");
    expect(ordinary.success.providers.activeProviders).toEqual(["nexi"]);
    expect(
      await Effect.runPromise(
        ordinary.success.providers.selectForCustomer(syntheticCustomer)
      )
    ).toBe("nexi");
  }

  // Verified preview api host with explicit checkoutPayment: "mock".
  const previewDb = await makeRecordingWorkspaceDatabase();
  const preview = await buildStatus(
    settingsFor(runtime),
    previewExternalProviders({
      binding: bindingFor(runtime),
      role: "api",
      ...previewDeps(),
      checkoutPayment: "mock",
    }),
    previewDb.layer
  );
  expect(preview._tag).toBe("Success");
  if (preview._tag === "Success") {
    expect(preview.success.hasStatus).toBe("Some");
    expect(preview.success.providers.activeProviders).toEqual(["mock"]);
    expect(
      await Effect.runPromise(
        preview.success.providers.selectForCustomer(syntheticCustomer)
      )
    ).toBe("mock");

    // Existing mock provider works for synthetic email and rejects real customer email.
    const adapter = preview.success.providers.forAttempt("mock");
    const prepared = await Effect.runPromise(
      adapter.prepareSession({
        amount: { value: 25_000, exponent: 2, currency: "CZK" },
        customer: syntheticCustomer,
        locale: "en-US",
        correlationId: "status-container-mock",
        notificationUrl:
          "https://deskohub-synthetic-1878.vercel.app/api/preview-payments/mock-payment",
        resultUrl:
          "https://deskohub-synthetic-1878.vercel.app/en-US/checkout/pay/return/order-1",
        cancelUrl:
          "https://deskohub-synthetic-1878.vercel.app/en-US/checkout/pay/return/order-1?cancelled=1",
      })
    );
    await Effect.runPromise(prepared.create);
    expect(previewDb.statements).toHaveLength(1);

    const realExit = await Effect.runPromiseExit(
      adapter.prepareSession({
        amount: { value: 25_000, exponent: 2, currency: "CZK" },
        customer: {
          name: "Real Customer",
          email: testEmailAddress("status-container-real"),
        },
        locale: "en-US",
        correlationId: "status-container-real",
        notificationUrl:
          "https://deskohub-synthetic-1878.vercel.app/api/preview-payments/mock-payment",
        resultUrl:
          "https://deskohub-synthetic-1878.vercel.app/en-US/checkout/pay/return/order-1",
        cancelUrl:
          "https://deskohub-synthetic-1878.vercel.app/en-US/checkout/pay/return/order-1?cancelled=1",
      })
    );
    expect(Exit.isFailure(realExit)).toBe(true);
  }
});

test("checkout status rejects missing, worker and sibling payment settings", async () => {
  const apiRuntime = runtimeFor(1878, "api");
  const workerRuntime = runtimeFor(1878, "tasks-worker");
  const expectedFailure = {
    _tag: "Failure",
    failure: {
      _tag: "ConfigError",
      cause: {
        _tag: "SourceError",
        message:
          'Preview external provider "checkoutPayment" is disabled for this runtime.',
      },
    },
  };

  // Preview api host omitting checkoutPayment fails closed without falling back to Nexi.
  expect(
    await buildStatus(
      {
        ...settingsFor(apiRuntime),
        NEXI_API_ORIGIN: "https://nexi.invalid",
        NEXI_API_KEY: "synthetic-nexi-key",
      },
      previewExternalProviders({
        binding: bindingFor(apiRuntime),
        role: "api",
        ...previewDeps(),
      })
    )
  ).toMatchObject(expectedFailure);

  // Worker role (with or without checkoutPayment: "mock") fails closed.
  expect(
    await buildStatus(
      settingsFor(workerRuntime),
      previewExternalProviders({
        binding: bindingFor(workerRuntime),
        role: "tasks-worker",
        ...previewDeps(),
        checkoutPayment: "mock",
      })
    )
  ).toMatchObject(expectedFailure);

  // Mismatched PR/database fails closed.
  expect(
    await buildStatus(
      settingsFor(runtimeFor(18780, "api")),
      previewExternalProviders({
        binding: bindingFor(apiRuntime),
        role: "api",
        ...previewDeps(),
        checkoutPayment: "mock",
      })
    )
  ).toMatchObject(expectedFailure);

  // Separate concurrent ContainerCheckoutStatus builds stay isolated.
  const apiB = runtimeFor(18780, "api");
  const [enabledResult, omittedResult, ordinaryResult] = await Promise.all([
    buildStatus(
      settingsFor(apiRuntime),
      previewExternalProviders({
        binding: bindingFor(apiRuntime),
        role: "api",
        ...previewDeps(),
        checkoutPayment: "mock",
      })
    ),
    buildStatus(
      settingsFor(apiB),
      previewExternalProviders({
        binding: bindingFor(apiB),
        role: "api",
        ...previewDeps(),
      })
    ),
    buildStatus(ordinaryStatusSettings, undefined),
  ]);
  expect(enabledResult._tag).toBe("Success");
  if (enabledResult._tag === "Success") {
    expect(enabledResult.success.providers.activeProviders).toEqual(["mock"]);
  }
  expect(omittedResult).toMatchObject(expectedFailure);
  expect(ordinaryResult._tag).toBe("Success");
  if (ordinaryResult._tag === "Success") {
    expect(ordinaryResult.success.providers.activeProviders).toEqual(["nexi"]);
  }
});
