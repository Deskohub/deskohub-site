import { expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { CurrentCustomerSession } from "@deskohub/workspace-customer-api";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  CallerUnauthenticated,
  layerCallerContextClient,
  PassesCheckoutRpcs,
  RequireCustomer,
} from "@deskohub/workspace-rpc";
import { Context, Effect, Exit, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import type { WorkspaceDatabase } from "../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import {
  makeRecordingWorkspaceDatabase,
  unusedWorkspaceDatabase,
} from "../../db/recording-database.test-utils";
import {
  type PreviewExternalProviders,
  previewExternalProviders,
} from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import { ordinaryHostStatement } from "../../shared/preview-host-markers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "../../shared/preview-runtime.test-utils";
import { workspaceHost } from "../../shared/workspace-host";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { PaymentSubmitDocuments } from "../checkout/backend/checkout/payment-submit-documents";
import { mockHostedPaymentPath } from "../checkout/backend/payment/mock-payment-provider";
import {
  type PaymentProvider,
  type PaymentProviderMode,
  PaymentProviders,
} from "../checkout/backend/payment/payment-provider";
import {
  forbidCheckoutNetwork,
  refusedCheckoutProviders,
  withNexiCredentials,
} from "../checkout/checkout-payment-host.test-utils";
import {
  checkoutPaymentMode,
  getProviderRuntime,
} from "../checkout/checkout-payment-runtime";
import { onlyReleased } from "../feature-flags/backend/fixed-release-switches.test-utils";
import { CoworkPassesReleaseGate } from "./backend/cowork-passes-release-gate";

const accountId = customerAccountIdSchema.make("synthetic-pass-buyer");
const buyerEmail = testEmailAddress("delivered+pass-provider-buyer");
const realCustomerEmail = testEmailAddress("real-pass-buyer");
const orderId = orderIdSchema.make("72823c14-d2de-4a19-94ec-8b70ad590242");
const displayedPriceFingerprint = "a".repeat(64);
const termsHash = "b".repeat(64);
const rulesHash = "c".repeat(64);
const sealedStateKey = `k1:${Buffer.alloc(32, 1).toString("base64url")}`;

const syntheticCustomer = {
  name: "Synthetic Buyer",
  email: buyerEmail,
};

const realCustomer = {
  name: "Real Buyer",
  email: realCustomerEmail,
};

const fallbackEligibleAttempt = {
  id: paymentAttemptIdSchema.make("0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11"),
  provider: "nexi" as const,
  state: "failed" as const,
  unpaidOutcome: "fallback_eligible" as const,
};

const reference = {
  providerOrderId: "synthetic-order-ref",
  correlationId: "synthetic-pass-correlation",
};

const terms = [
  {
    locale: "en-US" as const,
    termsAndConditions: {
      path: "/en-US/legal/terms",
      hash: termsHash,
    },
    operatingRules: {
      path: "/en-US/legal/rules",
      hash: rulesHash,
    },
  },
];

interface ObservedStep {
  readonly step:
    | "beginEntryPack"
    | "beginUnlimited"
    | "reprice"
    | "pay"
    | "refreshPurchaseStatus";
  readonly activeProviders: readonly PaymentProvider[];
  readonly selected: PaymentProvider;
  readonly selectedFallback: PaymentProvider;
  readonly nexiLookupFailure: string | undefined;
  readonly mockSessionFailure: string | undefined;
  readonly mockHostedPathname: string | undefined;
  readonly realCustomerRejected: boolean | undefined;
  readonly coworkPassesOpen: boolean;
  readonly termsPath: string | undefined;
  readonly termsHash: string | undefined;
  readonly rulesPath: string | undefined;
  readonly rulesHash: string | undefined;
  readonly autoRenewalOffered: boolean | undefined;
  readonly sessionAccountId: string | undefined;
}

// Give each RPC its host’s recorder. A slow request in one test or a parallel
// preview must never append to a different host's history.
class PassObservations extends Context.Service<
  PassObservations,
  {
    readonly observed: ObservedStep[];
    readonly prepareMockSession?: boolean;
  }
>()("test/PassObservations") {}

const inspectRuntime = (step: ObservedStep["step"]) =>
  Effect.gen(function* () {
    const { observed, prepareMockSession } = yield* PassObservations;
    const providers = yield* PaymentProviders;
    const selected = yield* providers.selectForCustomer(syntheticCustomer);
    const selectedFallback = yield* providers.selectForCustomer(
      syntheticCustomer,
      fallbackEligibleAttempt
    );
    const nexiLookupExit = yield* Effect.exit(
      providers.forAttempt("nexi").lookup(reference)
    );
    const nexiLookupFailure = Exit.isFailure(nexiLookupExit)
      ? String(nexiLookupExit.cause)
      : undefined;

    let mockSessionFailure: string | undefined;
    let mockHostedPathname: string | undefined;
    let realCustomerRejected: boolean | undefined;
    if (prepareMockSession || !providers.activeProviders.includes("mock")) {
      const mockExit = yield* Effect.exit(
        providers.forAttempt("mock").prepareSession({
          amount: { value: 30_000, exponent: 2, currency: "CZK" },
          customer: syntheticCustomer,
          locale: "en-US",
          correlationId: `pass-${step}`,
          notificationUrl:
            "https://workspace.example.test/api/preview-payments/mock-payment",
          resultUrl: `https://workspace.example.test/en-US/passes/status/${orderId}`,
          cancelUrl: `https://workspace.example.test/en-US/passes/status/${orderId}?cancelled=1`,
        })
      );
      if (Exit.isSuccess(mockExit)) {
        const created = yield* mockExit.value.create;
        mockHostedPathname = new URL(created.hostedPage).pathname;
        const realExit = yield* Effect.exit(
          providers.forAttempt("mock").prepareSession({
            amount: { value: 30_000, exponent: 2, currency: "CZK" },
            customer: realCustomer,
            locale: "en-US",
            correlationId: `pass-${step}-real`,
            notificationUrl:
              "https://workspace.example.test/api/preview-payments/mock-payment",
            resultUrl: `https://workspace.example.test/en-US/passes/status/${orderId}`,
            cancelUrl: `https://workspace.example.test/en-US/passes/status/${orderId}?cancelled=1`,
          })
        );
        realCustomerRejected = Exit.isFailure(realExit);
      } else {
        mockSessionFailure = String(mockExit.cause);
      }
    }

    const coworkPassesOpen = yield* CoworkPassesReleaseGate.isOpen;
    const documents = yield* PaymentSubmitDocuments;
    const docSet =
      step === "refreshPurchaseStatus"
        ? undefined
        : yield* documents.forLocale("en-US");
    const session = yield* Effect.serviceOption(CurrentCustomerSession);

    observed.push({
      step,
      activeProviders: providers.activeProviders,
      selected,
      selectedFallback,
      nexiLookupFailure,
      mockSessionFailure,
      mockHostedPathname,
      realCustomerRejected,
      coworkPassesOpen,
      termsPath: docSet?.termsAndConditions.path,
      termsHash: docSet?.termsAndConditions.hash,
      rulesPath: docSet?.operatingRules.path,
      rulesHash: docSet?.operatingRules.hash,
      autoRenewalOffered: docSet?.unlimitedAutoRenewalOffered,
      sessionAccountId: Option.isSome(session)
        ? session.value.accountId
        : undefined,
    });
  });

const passCheckout = await import("./backend/pass-checkout");
mock.module("./backend/pass-checkout", () => ({
  ...passCheckout,
  beginEntryPackCheckout: () =>
    inspectRuntime("beginEntryPack").pipe(
      Effect.as({ status: "signed_out" as const })
    ),
  beginUnlimitedCheckout: () =>
    inspectRuntime("beginUnlimited").pipe(
      Effect.as({ status: "signed_out" as const })
    ),
  repricePassCheckout: () =>
    inspectRuntime("reprice").pipe(
      Effect.as({ status: "code_unavailable" as const })
    ),
  payPassCheckout: () =>
    inspectRuntime("pay").pipe(
      Effect.as({
        status: "hosted" as const,
        statusUrl: `/en-US/passes/status/${orderId}`,
        redirectUrl: "https://payments.example.test/hosted",
      })
    ),
}));

const entryPackStatus = await import("./backend/entry-pack-status");
mock.module("./backend/entry-pack-status", () => ({
  ...entryPackStatus,
  loadEntryPackStatus: () =>
    inspectRuntime("refreshPurchaseStatus").pipe(
      Effect.as({ status: "not_found" as const })
    ),
}));

const { PassesCheckoutRpcHandlers } = await import(
  "./passes-checkout-rpc-handlers"
);

const ordinaryBackendSettings = (stageSettings: Settings): Settings => ({
  WORKSPACE_PUBLIC_ORIGIN: "https://workspace.example.test",
  CHECKOUT_PAY_STATE_KEYS: sealedStateKey,
  DOTYPOS_API_URL: "https://dotypos.test.invalid/v2",
  DOTYPOS_BRANCH_ID: "1",
  DOTYPOS_CLIENT_ID: "client",
  DOTYPOS_CLIENT_SECRET: "client-secret",
  DOTYPOS_CLOUD_ID: "2",
  DOTYPOS_EMPLOYEE_ID: "3",
  DOTYPOS_REFRESH_TOKEN: "refresh-token",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "synthetic-calendar",
  GOOGLE_CALENDAR_PRIVATE_KEY: "synthetic-key",
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "synthetic-limitations",
  GOOGLE_CALENDAR_SALES_ID: "synthetic-sales",
  ...stageSettings,
});

const previewBackendSettings = (runtimeSettings: Settings): Settings => ({
  WORKSPACE_PUBLIC_ORIGIN: "https://workspace.example.test",
  CHECKOUT_PAY_STATE_KEYS: sealedStateKey,
  ...runtimeSettings,
});

const client = RpcTest.makeClient(PassesCheckoutRpcs, { flatten: true });

interface HostOptions {
  readonly observed: ObservedStep[];
  readonly prepareMockSession?: boolean;
  readonly settings: Settings;
  readonly providers?: Layer.Layer<PreviewExternalProviders>;
  readonly database?: Layer.Layer<WorkspaceDatabase>;
  readonly released?: readonly (
    | "cowork_passes"
    | "cowork_unlimited_auto_renewal"
  )[];
  readonly authenticated?: boolean;
}

const runRpc = <A, E>(
  options: HostOptions,
  run: (rpc: Effect.Success<typeof client>) => Effect.Effect<A, E>
) =>
  Effect.runPromiseExit(
    client.pipe(
      Effect.flatMap(run),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          PassesCheckoutRpcHandlers,
          Layer.succeed(PassObservations, options),
          CallerContextLive,
          Layer.succeed(RequireCustomer, (effect) =>
            options.authenticated === false
              ? Effect.fail(new CallerUnauthenticated())
              : Effect.provideService(effect, CurrentCustomerSession, {
                  accountId,
                  email: buyerEmail,
                  locale: "en-US",
                })
          ),
          onlyReleased(...(options.released ?? ["cowork_passes"])),
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "en-US",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              options.database ?? unusedWorkspaceDatabase,
              Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
              options.providers
                ? workspaceHost("installed-preview")
                : ordinaryHostStatement,
              options.providers ?? Layer.empty,
              configured(options.settings)
            )
          )
        )
      )
    )
  );

const beginEntryPackPayload = {
  terms,
  orderId,
  locale: "en-US" as const,
  product: {
    kind: "entry-pack" as const,
    tier: "open-space" as const,
    size: 5 as const,
  },
  buyerEmail,
};

const beginUnlimitedPayload = {
  terms,
  orderId,
  locale: "en-US" as const,
  selection: {
    startDate: "2099-07-01",
    tier: "open-space" as const,
    coffee: false,
  },
  buyerEmail,
};

const repricePayload = {
  terms,
  orderId,
  productKind: "entry-pack" as const,
  displayedPriceFingerprint,
};

const beginPack = (host: HostOptions) =>
  runRpc(host, (rpc) =>
    rpc("PassesCheckout.beginEntryPack", beginEntryPackPayload)
  );
const beginUnlimited = (host: HostOptions) =>
  runRpc(host, (rpc) =>
    rpc("PassesCheckout.beginUnlimited", beginUnlimitedPayload)
  );
const repricePass = (host: HostOptions) =>
  runRpc(host, (rpc) => rpc("PassesCheckout.reprice", repricePayload));

const runSetup = async (host: HostOptions) => {
  for (const step of [beginPack, beginUnlimited, repricePass]) {
    expect((await step(host))._tag).toBe("Success");
  }
};

const pay = (host: HostOptions, provider: PaymentProviderMode) =>
  runRpc(host, (rpc) =>
    rpc("PassesCheckout.pay", {
      orderId,
      provider,
      productKind: "entry-pack",
      terms,
      accepted: true,
      acceptedDocuments: [],
    })
  );
const refresh = (host: HostOptions, provider: PaymentProviderMode) =>
  runRpc(host, (rpc) =>
    rpc("PassesCheckout.refreshPurchaseStatus", {
      orderId,
      viewer: "site",
      provider,
    })
  );

const checkPayAndRefresh = async (
  host: HostOptions,
  provider: PaymentProviderMode,
  expected: "Success" | "Failure"
) => {
  const { observed } = host;
  observed.length = 0;
  expect((await pay(host, provider))._tag).toBe(expected);
  expect((await refresh(host, provider))._tag).toBe(expected);
  if (expected === "Failure") expect(observed).toHaveLength(0);
};

const makeInstalledPreviewHost = (
  prNumber: number,
  label: string,
  database: Layer.Layer<WorkspaceDatabase>,
  released?: HostOptions["released"]
): HostOptions => {
  const runtime = runtimeFor(prNumber, "api");
  const harness = makePreviewHarness(label);
  return {
    observed: [],
    settings: previewBackendSettings(runtimeSettingsFor(runtime)),
    providers: previewExternalProviders({
      binding: bindingFor(runtime),
      role: "api",
      dotypos: harness.dotypos,
      calendarResources: harness.calendarResources,
      calendar: harness.calendar,
      checkoutPayment: "mock",
    }),
    database,
    ...(released && { released }),
  };
};

forbidCheckoutNetwork();

test("installed preview API runs pass checkout setup steps on the host mock provider without ambient Nexi", async () => {
  const database = await makeRecordingWorkspaceDatabase();
  const host = makeInstalledPreviewHost(1878, "pass-1878", database.layer, [
    "cowork_passes",
    "cowork_unlimited_auto_renewal",
  ]);

  const { observed } = host;
  await runSetup({ ...host, prepareMockSession: true });
  expect(observed.map((step) => step.step)).toEqual([
    "beginEntryPack",
    "beginUnlimited",
    "reprice",
  ]);
  for (const step of observed) {
    expect(step.activeProviders).toEqual(["mock"]);
    expect(step.selected).toBe("mock");
    expect(step.nexiLookupFailure).toContain(
      "Nexi is unavailable on an installed preview."
    );
    expect(step.mockHostedPathname).toBe(mockHostedPaymentPath);
    expect(step.realCustomerRejected).toBe(true);
    expect(step.coworkPassesOpen).toBe(true);
    expect(step.termsPath).toBe("/en-US/legal/terms");
    expect(step.termsHash).toBe(termsHash);
    expect(step.rulesPath).toBe("/en-US/legal/rules");
    expect(step.rulesHash).toBe(rulesHash);
    expect(step.autoRenewalOffered).toBe(true);
    expect(step.sessionAccountId).toBe(accountId);
  }
});

test.each([
  "production",
  "development",
  "sandbox",
  "preview",
  undefined,
] as const)(
  "ordinary %s pass setup uses Nexi, even if the preview environment names another provider",
  async (stage) => {
    const stageSettings: Settings =
      stage === undefined
        ? {}
        : {
            WORKSPACE_DEPLOYMENT_STAGE: stage,
            ...(stage === "preview" && {
              WORKSPACE_PAYMENT_PROVIDER: "mock",
              VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-bypass",
            }),
          };
    const observed: ObservedStep[] = [];
    const database = await makeRecordingWorkspaceDatabase();
    const host = {
      observed,
      settings: ordinaryBackendSettings(stageSettings),
      database: database.layer,
    };

    await runSetup(host);
    expect(observed).toHaveLength(3);
    for (const step of observed) {
      expect(step.activeProviders).toEqual(["nexi"]);
      expect(step.selected).toBe("nexi");
      expect(step.selectedFallback).toBe("nexi");
      expect(step.mockSessionFailure).toContain(
        "Test payment sessions are unavailable."
      );
    }
    expect(database.statements).toHaveLength(0);
  }
);

test("explicit provider matching on pay and refreshPurchaseStatus stays enforced on installed previews and ordinary hosts", async () => {
  const database = await makeRecordingWorkspaceDatabase();
  const installedHost = makeInstalledPreviewHost(
    1878,
    "pass-explicit",
    database.layer
  );

  for (const mismatched of ["nexi", "fallback"] as const) {
    await checkPayAndRefresh(installedHost, mismatched, "Failure");
  }
  const { observed } = installedHost;
  await checkPayAndRefresh(installedHost, "mock", "Success");
  expect(observed.map((step) => step.activeProviders)).toEqual([
    ["mock"],
    ["mock"],
  ]);
  for (const step of observed) {
    expect(step.nexiLookupFailure).toContain(
      "Nexi is unavailable on an installed preview."
    );
  }
});

test.each([
  ["preview", "nexi", ["nexi"], "nexi", "nexi"],
  ["preview", "mock", ["nexi", "mock"], "mock", "mock"],
  ["preview", "fallback", ["nexi", "mock"], "nexi", "mock"],
  ["sandbox", "fallback", ["nexi", "mock"], "nexi", "mock"],
  ["production", "mock", ["nexi"], "nexi", "nexi"],
  ["production", "fallback", ["nexi"], "nexi", "nexi"],
] as const)(
  "ordinary %s keeps its %s selection for payment and status",
  async (stage, provider, activeProviders, selected, selectedFallback) => {
    const database = await makeRecordingWorkspaceDatabase();
    const observed: ObservedStep[] = [];
    const host = {
      observed,
      settings: ordinaryBackendSettings({ WORKSPACE_DEPLOYMENT_STAGE: stage }),
      database: database.layer,
    };
    await checkPayAndRefresh(host, provider, "Success");
    expect(observed).toHaveLength(2);
    for (const step of observed) {
      expect(step.activeProviders).toEqual(activeProviders);
      expect(step.selected).toBe(selected);
      expect(step.selectedFallback).toBe(selectedFallback);
    }
  }
);

const invalidPreviewHosts = () => {
  const apiRuntime = runtimeFor(1878, "api");
  const workerRuntime = runtimeFor(1878, "tasks-worker");
  const siblingRuntime = runtimeFor(18780, "api");
  const redeployed = runtimeFor(1878, "api");
  redeployed.input.expected.deploymentId = "dpl_Redeployed1878";
  redeployed.input.env.WORKSPACE_PREVIEW_DEPLOYMENT_ID = "dpl_Redeployed1878";
  const harness = makePreviewHarness("pass-refused");
  const previewLayers = {
    dotypos: harness.dotypos,
    calendarResources: harness.calendarResources,
    calendar: harness.calendar,
  };
  const apiEnabled = previewExternalProviders({
    binding: bindingFor(apiRuntime),
    role: "api",
    ...previewLayers,
    checkoutPayment: "mock",
  });

  // Cases where dotypos and calendar are validly installed and only
  // checkoutPayment is disabled, wrong role, mismatched, or invalid, plus
  // every shared refusedCheckoutProviders case.
  const checkoutPaymentOnlyRefusals = [
    {
      settings: runtimeSettingsFor(apiRuntime),
      providers: previewExternalProviders({
        binding: bindingFor(apiRuntime),
        role: "api",
        ...previewLayers,
      }),
    },
    {
      settings: runtimeSettingsFor(workerRuntime),
      providers: previewExternalProviders({
        binding: bindingFor(workerRuntime),
        role: "tasks-worker",
        ...previewLayers,
        checkoutPayment: "mock",
      }),
    },
    {
      settings: runtimeSettingsFor(apiRuntime),
      providers: Reflect.apply(previewExternalProviders, undefined, [
        {
          binding: bindingFor(apiRuntime),
          role: "api",
          ...previewLayers,
          checkoutPayment: "nexi",
        },
      ]),
    },
    ...[
      runtimeSettingsFor(siblingRuntime),
      runtimeSettingsFor(workerRuntime),
      runtimeSettingsFor(redeployed),
      {
        ...runtimeSettingsFor(apiRuntime),
        DATABASE_URL: runtimeSettingsFor(siblingRuntime).DATABASE_URL,
      },
      {
        ...runtimeSettingsFor(apiRuntime),
        WORKSPACE_DEPLOYMENT_STAGE: "production",
      },
    ].map((settings) => ({ settings, providers: apiEnabled })),
  ];

  return [...checkoutPaymentOnlyRefusals, ...refusedCheckoutProviders()];
};
test.each(
  invalidPreviewHosts().map((entry, index) => [index + 1, entry] as const)
)(
  "unverified preview %d cannot start, reprice, pay or refresh a pass through ambient Nexi",
  async (_, { settings, providers }) => {
    const observed: ObservedStep[] = [];
    const host = {
      observed,
      settings: previewBackendSettings(withNexiCredentials(settings)),
      providers,
    };

    const exits = await Promise.all([
      beginPack(host),
      beginUnlimited(host),
      repricePass(host),
      pay(host, "mock"),
      refresh(host, "mock"),
    ]);
    for (const exit of exits) {
      expect(exit._tag).toBe("Failure");
    }
    expect(observed).toHaveLength(0);
  }
);

test("requests cannot choose host or fall back from invalid providers, and release/auth gates remain intact", async () => {
  const database = await makeRecordingWorkspaceDatabase();
  const installedHost = makeInstalledPreviewHost(
    1878,
    "pass-gates",
    database.layer
  );
  const ordinaryPreviewHost: HostOptions = {
    observed: [],
    settings: ordinaryBackendSettings({
      WORKSPACE_DEPLOYMENT_STAGE: "preview",
    }),
    database: database.layer,
  };

  for (const host of [installedHost, ordinaryPreviewHost]) {
    const { observed } = host;
    for (const invalid of ["host", "invalid", ""] as const) {
      observed.length = 0;
      const payExit = await runRpc(host, (rpc) =>
        Reflect.apply(rpc, undefined, [
          "PassesCheckout.pay",
          {
            orderId,
            productKind: "entry-pack",
            provider: invalid,
            terms,
            accepted: true,
            acceptedDocuments: [],
          },
        ])
      );
      const statusExit = await runRpc(host, (rpc) =>
        Reflect.apply(rpc, undefined, [
          "PassesCheckout.refreshPurchaseStatus",
          {
            orderId,
            viewer: "site",
            provider: invalid,
          },
        ])
      );
      expect(Exit.isFailure(payExit)).toBe(true);
      expect(Exit.isFailure(statusExit)).toBe(true);
      expect(observed).toHaveLength(0);
    }
  }

  // Runtime helpers also reject "host" on request-mode APIs and reject invalid
  // providers without falling back to Nexi or loading mock on either host.
  const installedEnv = Layer.mergeAll(
    installedHost.providers ?? Layer.empty,
    database.layer,
    configured(installedHost.settings)
  );
  const ordinaryEnv = Layer.mergeAll(
    database.layer,
    configured(ordinaryPreviewHost.settings)
  );
  for (const env of [installedEnv, ordinaryEnv]) {
    for (const invalid of ["host", "invalid", ""] as const) {
      const modeResult = await Effect.runPromise(
        Reflect.apply(checkoutPaymentMode, undefined, [invalid]).pipe(
          Effect.provide(env),
          Effect.result
        )
      );
      expect(modeResult).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ConfigError" },
      });
    }
    for (const invalid of ["host", "invalid", ""] as const) {
      const runtimeResult = await Effect.runPromise(
        Reflect.apply(getProviderRuntime, undefined, [invalid]).pipe(
          Effect.provide(env),
          Effect.result
        )
      );
      expect(runtimeResult).toMatchObject({
        _tag: "Failure",
        failure: { _tag: "ConfigError" },
      });
    }
  }

  const { observed } = installedHost;
  // Extra provider fields on setup RPC payloads cannot override host selection.
  observed.length = 0;
  const extraOnInstalled = await runRpc(installedHost, (rpc) =>
    rpc("PassesCheckout.beginEntryPack", {
      ...beginEntryPackPayload,
      ...{ provider: "nexi" },
    })
  );
  expect(Exit.isSuccess(extraOnInstalled)).toBe(true);
  expect(observed[0]?.activeProviders).toEqual(["mock"]);

  ordinaryPreviewHost.observed.length = 0;
  const extraOnOrdinary = await runRpc(ordinaryPreviewHost, (rpc) =>
    rpc("PassesCheckout.beginEntryPack", {
      ...beginEntryPackPayload,
      ...{ provider: "mock" },
    })
  );
  expect(Exit.isSuccess(extraOnOrdinary)).toBe(true);
  expect(ordinaryPreviewHost.observed[0]?.activeProviders).toEqual(["nexi"]);

  // Release gate withheld stays closed on installed preview.
  observed.length = 0;
  const withheld = await runRpc({ ...installedHost, released: [] }, (rpc) =>
    rpc("PassesCheckout.beginEntryPack", beginEntryPackPayload)
  );
  expect(Exit.isSuccess(withheld)).toBe(true);
  expect(observed[0]?.coworkPassesOpen).toBe(false);
  expect(observed[0]?.autoRenewalOffered).toBe(false);

  // Unauthenticated callers are still refused on every customer-gated step.
  observed.length = 0;
  const unauthenticatedHost = { ...installedHost, authenticated: false };
  const unauthenticatedExits = await Promise.all([
    beginPack(unauthenticatedHost),
    beginUnlimited(unauthenticatedHost),
    repricePass(unauthenticatedHost),
    pay(unauthenticatedHost, "mock"),
  ]);
  for (const exit of unauthenticatedExits) {
    expect(exit._tag).toBe("Failure");
  }
  expect(observed).toHaveLength(0);
  expect(database.statements).toHaveLength(0);
});

test("concurrent pass checkout setup calls stay isolated across installed, disabled, worker, and ordinary hosts", async () => {
  const dbA = await makeRecordingWorkspaceDatabase();
  const dbB = await makeRecordingWorkspaceDatabase();
  const hostA = makeInstalledPreviewHost(1878, "pass-iso-a", dbA.layer);
  const hostB = makeInstalledPreviewHost(18780, "pass-iso-b", dbB.layer);

  const disabledRuntime = runtimeFor(18780, "api");
  const disabledHarness = makePreviewHarness("pass-iso-disabled");
  const disabledHost: HostOptions = {
    observed: [],
    settings: previewBackendSettings(runtimeSettingsFor(disabledRuntime)),
    providers: previewExternalProviders({
      binding: bindingFor(disabledRuntime),
      role: "api",
      dotypos: disabledHarness.dotypos,
      calendarResources: disabledHarness.calendarResources,
      calendar: disabledHarness.calendar,
    }),
  };

  const workerRuntime = runtimeFor(1878, "tasks-worker");
  const workerHarness = makePreviewHarness("pass-iso-worker");
  const workerHost: HostOptions = {
    observed: [],
    settings: previewBackendSettings(runtimeSettingsFor(workerRuntime)),
    providers: previewExternalProviders({
      binding: bindingFor(workerRuntime),
      role: "tasks-worker",
      dotypos: workerHarness.dotypos,
      calendarResources: workerHarness.calendarResources,
      calendar: workerHarness.calendar,
      checkoutPayment: "mock",
    }),
  };

  const ordinaryHost: HostOptions = {
    observed: [],
    settings: ordinaryBackendSettings({
      WORKSPACE_DEPLOYMENT_STAGE: "production",
    }),
  };

  const results = await Promise.all([
    beginPack(hostA),
    beginUnlimited(hostB),
    repricePass(disabledHost),
    beginPack(workerHost),
    repricePass(ordinaryHost),
  ]);
  expect(results.map((result) => result._tag)).toEqual([
    "Success",
    "Success",
    "Failure",
    "Failure",
    "Success",
  ]);
  expect(hostA.observed).toMatchObject([
    { step: "beginEntryPack", activeProviders: ["mock"] },
  ]);
  expect(hostB.observed).toMatchObject([
    { step: "beginUnlimited", activeProviders: ["mock"] },
  ]);
  expect(ordinaryHost.observed).toMatchObject([
    { step: "reprice", activeProviders: ["nexi"] },
  ]);
  expect(disabledHost.observed).toEqual([]);
  expect(workerHost.observed).toEqual([]);
  expect(dbA.statements).toHaveLength(0);
  expect(dbB.statements).toHaveLength(0);
});
