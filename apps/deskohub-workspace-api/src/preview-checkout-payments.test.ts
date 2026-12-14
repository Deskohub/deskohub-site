import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { makeRecordingWorkspaceDatabase } from "@deskohub/workspace-backend/db/recording-database.test-utils";
import { CheckoutAnalytics } from "@deskohub/workspace-backend/features/checkout/backend/analytics/checkout-analytics.service";
import { PaidFulfillmentQueueService } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue.service";
import { mockHostedPaymentPath } from "@deskohub/workspace-backend/features/checkout/backend/payment/mock-payment-provider";
import { PaymentProviders } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider";
import { LatePaymentRecoveryRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/late-payment-recovery.repository";
import { PaymentLifecycleRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-lifecycle.repository";
import {
  checkoutPaymentMode,
  enqueueLatePaymentRecovery,
  enqueuePaidFulfillment,
  getCheckoutUrls,
  getProviderRuntime,
  orderHandlers,
} from "@deskohub/workspace-backend/features/checkout/checkout-payment-runtime";
import {
  authorizeMockPaymentRpc,
  processMockPaymentWebhookRpc,
} from "@deskohub/workspace-backend/features/checkout/mock-payment-rpc";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import { ConfiguredCloudTasksPublisher } from "@deskohub/workspace-backend/shared/backend/queue/configured-cloud-tasks-publisher";
import { QueuePublisher } from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { workspaceQueueTopics } from "@deskohub/workspace-backend/shared/backend/queue/workspace-queue-topics";
import {
  type PreviewRole,
  previewBackendBranchTag,
  previewPaymentQueues,
  previewProject,
  previewServiceOrigin,
  taggedCloudRunOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { reservationIdForOrder } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { sandboxServiceAccount } from "@deskohub/workspace-infrastructure/src/config/stack-config.test-utils";
import {
  type PreviewTarget,
  previewImageRepository,
  previewRoles,
  previewServiceProps,
  previewWorkerTag,
} from "@deskohub/workspace-infrastructure/src/preview/preview-services";
import { ConfigProvider, Effect, Exit, Layer } from "effect";
import { FetchHttpClient } from "effect/http";

// The manual sandbox preview's API, as the backend preview workflow deploys
// it: a synthetic target whose public origin is the immutable Vercel
// deployment the operator approved.
const publicOrigin = "https://workspace-immutable-synthetic.vercel.app";
const target: PreviewTarget = {
  pr: "8",
  binding: {
    commitSha: "a".repeat(40),
    deploymentId: "dpl_syntheticPreview",
    branchTag: previewBackendBranchTag("feature/synthetic-checkout"),
    databaseEndpoint: "d".repeat(64),
  },
  neonBranch: "br-synthetic-preview",
  image: `${previewImageRepository}@sha256:${"e".repeat(64)}`,
  signingVersion: "3",
  publicOrigin,
  databaseVersion: "5",
  workerBaseOrigin: previewServiceOrigin("tasks-worker"),
};

/** The API container's environment, each secret reference a synthetic value. */
const apiEnvironment = (
  overrides: Record<string, string> = {},
  deployment: PreviewTarget = target
) => {
  const [container] = previewServiceProps("api", deployment).template
    .containers;
  return {
    ...Object.fromEntries(
      (container?.env ?? []).map((variable) => [
        variable.name,
        "value" in variable ? variable.value : `synthetic-${variable.name}`,
      ])
    ),
    ...overrides,
  };
};

const onApi = <A, E, R>(
  effect: Effect.Effect<A, E, R>,
  overrides?: Record<string, string>
) =>
  effect.pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown(apiEnvironment(overrides))
      )
    )
  );

const syntheticCustomer = {
  name: "Synthetic customer",
  email: testEmailAddress("delivered+preview-checkout"),
};
const orderId = orderIdSchema.make("01a24fb1-f37f-75c0-a1e4-8189ed2a94ca");

test("the manual preview API carries no payment provider, bypass or webhooks settings of its own", () => {
  const environment = apiEnvironment();
  expect(environment).toMatchObject({
    WORKSPACE_DEPLOYMENT_STAGE: "preview",
    WORKSPACE_PUBLIC_ORIGIN: publicOrigin,
  });
  for (const name of [
    "WORKSPACE_PAYMENT_PROVIDER",
    "WORKSPACE_WEBHOOKS_ORIGIN",
    "VERCEL_AUTOMATION_BYPASS_SECRET",
    "NEXI_API_ORIGIN",
    "NEXI_API_KEY",
  ]) {
    expect(environment).not.toHaveProperty(name);
  }
});

test.each(["mock", "fallback", "nexi"] as const)(
  "the manual preview API keeps the caller's %s payment mode",
  async (mode) => {
    expect(await Effect.runPromise(onApi(checkoutPaymentMode(mode)))).toBe(
      mode
    );
  }
);

test.each(["production", "development"])(
  "a %s API ignores a caller's mock payment mode",
  async (stage) => {
    for (const mode of ["mock", "fallback"] as const) {
      expect(
        await Effect.runPromise(
          onApi(checkoutPaymentMode(mode), {
            WORKSPACE_DEPLOYMENT_STAGE: stage,
          })
        )
      ).toBe("nexi");
    }
  }
);

test("a mock checkout on the manual preview API hosts and returns its test payment on the immutable preview", async () => {
  const database = await makeRecordingWorkspaceDatabase();
  const { runtime, urls } = await Effect.runPromise(
    onApi(
      Effect.all({
        runtime: getProviderRuntime("mock"),
        urls: Effect.map(getCheckoutUrls, ({ urls }) => urls),
      }).pipe(Effect.provide(database.layer))
    )
  );
  expect(runtime.mode).toBe("mock");

  const { adapter, provider, hostedPage } = await Effect.runPromise(
    Effect.gen(function* () {
      const providers = yield* PaymentProviders;
      const provider = yield* providers.selectForCustomer(syntheticCustomer);
      const adapter = providers.forAttempt(provider);
      const prepared = yield* adapter.prepareSession({
        amount: { value: 30_000, exponent: 2, currency: "CZK" },
        customer: syntheticCustomer,
        locale: "en-US",
        correlationId: "synthetic-preview-checkout",
        notificationUrl: urls.notificationUrl(provider),
        resultUrl: urls.payReturnUrl("en-US", orderId, provider),
        cancelUrl: urls.payReturnUrl("en-US", orderId, provider, "cancelled"),
      });
      const { hostedPage } = yield* prepared.create;
      return { adapter, provider, hostedPage };
    }).pipe(Effect.provide(runtime.providers))
  );
  expect(provider).toBe("mock");

  // The browser opens the test payment page on the preview it booked on,
  // and its decision returns there without a protection bypass.
  const page = new URL(hostedPage);
  expect(page.origin).toBe(publicOrigin);
  expect(page.pathname).toBe(mockHostedPaymentPath);
  const returnUrl = `${publicOrigin}/en-US/checkout/pay/return/${orderId}`;
  expect(urls.payReturnUrl("en-US", orderId, "mock")).toBe(returnUrl);
  expect(
    database.statements.some(({ params }) =>
      params.some((param) => String(param) === returnUrl)
    )
  ).toBe(true);
  expect(urls.notificationUrl("mock")).toBe(
    `${publicOrigin}/api/preview-payments/mock-payment`
  );
  expect(
    urls.reservationStatusPath({
      locale: "en-US",
      orderId,
      outcome: "success",
      setBypassCookie: true,
    })
  ).toBe(`/en-US/reservation/status/${orderId}?outcome=success`);
  expect(urls.passPurchaseReturnDestination("web-app", orderId)).toBe(
    `${publicOrigin}/app/passes/purchases/${orderId}?after=payment`
  );

  // Real customers never reach a test payment.
  const refused = await Effect.runPromiseExit(
    adapter.prepareSession({
      amount: { value: 30_000, exponent: 2, currency: "CZK" },
      customer: {
        name: "Customer",
        email: testEmailAddress("preview-checkout-customer"),
      },
      locale: "en-US",
      correlationId: "synthetic-preview-checkout",
      notificationUrl: urls.notificationUrl("mock"),
      resultUrl: returnUrl,
      cancelUrl: returnUrl,
    })
  );
  expect(Exit.isFailure(refused)).toBe(true);
});

test.each(["nexi", "fallback"] as const)(
  "the first %s attempt fails before recording a payment without Nexi settings",
  async (mode) => {
    const database = await makeRecordingWorkspaceDatabase();
    const { runtime, checkout } = await Effect.runPromise(
      onApi(
        Effect.all({
          runtime: getProviderRuntime(mode),
          checkout: getCheckoutUrls,
        }).pipe(Effect.provide(database.layer))
      )
    );
    const handlers = orderHandlers(Layer.mock(QueuePublisher)({})).pipe(
      Layer.provide(
        Layer.mergeAll(
          database.layer,
          Layer.mock(WorkspaceReservationRepository)({}),
          Layer.mock(PaymentLifecycleRepository)({}),
          Layer.mock(PaidFulfillmentQueueService)({}),
          Layer.mock(LatePaymentRecoveryRepository)({})
        )
      )
    );
    let attempts = 0;
    let admissions = 0;
    const exit = await Effect.runPromiseExit(
      onApi(
        Effect.gen(function* () {
          const providers = yield* PaymentProviders;
          expect(providers.activeProviders).toEqual(
            mode === "fallback" ? ["nexi", "mock"] : ["nexi"]
          );
          expect(yield* providers.selectForCustomer(syntheticCustomer)).toBe(
            "nexi"
          );
          return yield* checkout.paymentSession({
            kind: "reservation",
            orderId,
            amount: { value: 30_000, exponent: 2, currency: "CZK" },
            customer: syntheticCustomer,
            locale: "en-US",
            correlationId: "synthetic-preview-checkout",
            beforeAttempt: Effect.sync(() => {
              attempts++;
            }),
            admitProvider: () => {
              admissions++;
              return Effect.die("Unexpected payment admission");
            },
          });
        }).pipe(
          Effect.scoped,
          Effect.provide(
            Layer.mergeAll(
              runtime.providers,
              handlers,
              Layer.mock(CheckoutAnalytics)({})
            )
          )
        )
      )
    );
    expect(attempts).toBe(0);
    expect(admissions).toBe(0);
    expect(exit).toMatchObject({
      _tag: "Failure",
      cause: {
        reasons: [
          {
            error: {
              code: "checkout_failed",
              message: "Nexi checkout could not be configured.",
            },
          },
        ],
      },
    });
    // Without the website's bypass, Nexi could not notify the protected preview.
    expect(checkout.urls.notificationUrl("nexi")).toBe(
      `${publicOrigin}/api/preview-payments/nexi`
    );
  }
);

test("only a preview API reads a test payment for the hosted page or settles its webhook", async () => {
  const capability = {
    paymentId: "mock-01a24fb1-f37f-75c0-a1e4-8189ed2a94ca",
    token: "0".repeat(64),
  };
  const preview = await makeRecordingWorkspaceDatabase();
  expect(
    await Effect.runPromise(
      onApi(authorizeMockPaymentRpc(capability)).pipe(
        Effect.provide(preview.layer)
      )
    )
  ).toBe(false);
  expect(preview.statements).toHaveLength(1);

  const production = await makeRecordingWorkspaceDatabase();
  const productionStage = { WORKSPACE_DEPLOYMENT_STAGE: "production" };
  expect(
    await Effect.runPromise(
      onApi(authorizeMockPaymentRpc(capability), productionStage).pipe(
        Effect.provide(production.layer)
      )
    )
  ).toBe(false);
  const webhook = await Effect.runPromiseExit(
    onApi(
      processMockPaymentWebhookRpc({
        notification: {
          eventId: "synthetic-mock-event",
          paymentId: capability.paymentId,
          token: capability.token,
        },
      }),
      productionStage
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          production.layer,
          Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
          Layer.mock(QueuePublisher)({})
        )
      )
    )
  );
  expect(webhook).toMatchObject({
    _tag: "Failure",
    cause: { reasons: [{ error: { failure: "inactive_provider" } }] },
  });
  expect(production.statements).toEqual([]);
});

const workerInvokers = {
  tasks: sandboxServiceAccount("preview-tasks", previewProject),
  scheduler: sandboxServiceAccount("preview-scheduler", previewProject),
};
const googleCalendarVersions = {
  GOOGLE_CALENDAR_PRIVATE_KEY: "11",
  GOOGLE_CALENDAR_SALES_ID: "12",
  GOOGLE_CALENDAR_SERVICE_ACCOUNT_EMAIL: "13",
  GOOGLE_CALENDAR_WORKSPACE_LIMITATIONS_ID: "14",
};
const providerTarget: PreviewTarget = {
  ...target,
  workerInvokers,
  dotyposVersions: {
    DOTYPOS_API_URL: "21",
    DOTYPOS_BRANCH_ID: "22",
    DOTYPOS_CLIENT_ID: "23",
    DOTYPOS_CLIENT_SECRET: "24",
    DOTYPOS_CLOUD_ID: "25",
    DOTYPOS_EMPLOYEE_ID: "26",
    DOTYPOS_REFRESH_TOKEN: "27",
  },
  workerProviders: { googleCalendarVersions },
};
const paymentTarget: PreviewTarget = {
  ...providerTarget,
  paymentQueues: "enabled",
};

/** A role's container environment, each secret reference a synthetic value. */
const serviceEnvironment = (role: PreviewRole, deployment: PreviewTarget) => {
  const [container] = previewServiceProps(role, deployment).template.containers;
  return Object.fromEntries(
    (container?.env ?? []).map((variable) => [
      variable.name,
      "value" in variable ? variable.value : `synthetic-${variable.name}`,
    ])
  );
};

/** Publishes through the Cloud Tasks publisher a role's template configures. */
const publishFrom = async (
  role: PreviewRole,
  deployment: PreviewTarget,
  publication: Effect.Effect<void, unknown, QueuePublisher>
) => {
  const requests: { endpoint: string; body: unknown }[] = [];
  const fetch = Object.assign(
    async (url: RequestInfo | URL, init?: RequestInit) => {
      const endpoint = String(url);
      if (new URL(endpoint).hostname === "metadata.google.internal") {
        return Response.json({ access_token: "synthetic", expires_in: 3600 });
      }
      requests.push({
        endpoint,
        body: JSON.parse(await new Response(init?.body).text()),
      });
      return Response.json({});
    },
    { preconnect: globalThis.fetch.preconnect }
  );
  const result = await publication.pipe(
    Effect.provide(ConfiguredCloudTasksPublisher),
    Effect.provideService(FetchHttpClient.Fetch, fetch),
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown(serviceEnvironment(role, deployment))
      )
    ),
    Effect.result,
    Effect.runPromise
  );
  return { requests, result };
};

const paymentPublications = [
  {
    topic: "workspace-paid-fulfillment",
    publication: enqueuePaidFulfillment({
      orderId: reservationIdForOrder(orderId),
    }),
  },
  {
    topic: "workspace-late-payment-recovery",
    publication: enqueueLatePaymentRecovery({
      paymentAttemptId: paymentAttemptIdSchema.make(
        "01a24fb1-f37f-75c0-a1e4-8189ed2a94cb"
      ),
    }),
  },
] as const;

test.each(previewRoles)(
  "the manual preview %s refuses payment queue topics without the payment queue opt-in",
  async (role) => {
    for (const deployment of [
      target,
      { ...target, workerInvokers },
      providerTarget,
    ]) {
      for (const { publication } of paymentPublications) {
        const { requests, result } = await publishFrom(
          role,
          deployment,
          publication
        );
        expect(result._tag).toBe("Failure");
        expect(requests).toEqual([]);
      }
    }
  }
);

test.each(previewRoles)(
  "the manual preview %s template routes payment topics to their dedicated queues and the generation's tagged tasks worker",
  async (role) => {
    const audience = previewServiceOrigin("tasks-worker");
    const worker = taggedCloudRunOrigin(
      audience,
      previewWorkerTag(paymentTarget)
    );
    for (const { topic, publication } of paymentPublications) {
      const { requests, result } = await publishFrom(
        role,
        paymentTarget,
        publication
      );
      expect(result._tag).toBe("Success");
      expect(requests).toMatchObject([
        {
          endpoint: `https://cloudtasks.googleapis.com/v2/projects/deskohub-workspace-sandbox/locations/europe-west1/queues/${previewPaymentQueues[topic].queueId}/tasks`,
          body: {
            task: {
              httpRequest: {
                url: `${worker}${workspaceQueueTopics[topic]}`,
                oidcToken: {
                  audience,
                  serviceAccountEmail: workerInvokers.tasks,
                },
              },
            },
          },
        },
      ]);
    }
  }
);
