import { expect, spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  DotyposCloudIdSchema,
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import {
  type EmailConfigTag,
  type EmailMessage,
  type EmailSendResult,
  EmailServiceTag,
  isConsoleEmailDeliveryId,
} from "@deskohub/email";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import {
  makeRecordingWorkspaceDatabase,
  rowValues,
} from "@deskohub/workspace-backend/db/recording-database.test-utils";
import { orders, passPurchases } from "@deskohub/workspace-backend/db/schema";
import { CustomerAccountSections } from "@deskohub/workspace-backend/features/account/backend/customer-account-sections";
import { CustomerEmailLocaleService } from "@deskohub/workspace-backend/features/account/backend/customer-email-locale.service";
import { passPurchaseAccountingSnapshotSchema } from "@deskohub/workspace-backend/features/accounting/accounting-document-snapshot-schema";
import { AccountingDocumentSnapshots } from "@deskohub/workspace-backend/features/accounting/accounting-document-snapshots";
import { AccountingSnapshotKeyService } from "@deskohub/workspace-backend/features/accounting/accounting-snapshot-key.service";
import { InvoiceEmailDeliveryService } from "@deskohub/workspace-backend/features/accounting/backend/invoice-email-delivery.service";
import { InvoiceRepository } from "@deskohub/workspace-backend/features/accounting/invoice.repository";
import { InvoiceEmailDeliveryRepository } from "@deskohub/workspace-backend/features/accounting/invoice-email-delivery.repository";
import { workspaceAccountingSupplier } from "@deskohub/workspace-backend/features/accounting/reservation-accounting-snapshot";
import { CheckoutAnalytics } from "@deskohub/workspace-backend/features/checkout/backend/analytics/checkout-analytics.service";
import { FioAccountPollRepository } from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-account-poll.repository";
import { FioAccountPoller } from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-account-poller.service";
import { FioAccounts } from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-accounts.service";
import { FioMovements } from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-movements.service";
import { publishFioPollJob } from "@deskohub/workspace-backend/features/checkout/backend/fio/fio-poll-queue";
import { WorkspaceCheckoutNetworkDetailsService } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/network-details.service";
import { paidFulfillmentTopic } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/paid-fulfillment-queue-publication";
import { WorkspaceReservationEmailService } from "@deskohub/workspace-backend/features/checkout/backend/fulfillment/workspace-reservation-email.service";
import { ReservationHoldCleanupScheduleService } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup-queue.service";
import { FioPaymentSettlementService } from "@deskohub/workspace-backend/features/checkout/backend/payment/fio-payment-settlement.service";
import { latePaymentRecoveryTopic } from "@deskohub/workspace-backend/features/checkout/backend/payment/late-payment-recovery-queue.service";
import { mockHostedPaymentPath } from "@deskohub/workspace-backend/features/checkout/backend/payment/mock-payment-provider";
import { PaymentProviders } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider";
import { LatePaymentRecoveryRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/late-payment-recovery.repository";
import { PaymentLifecycleRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/payment-lifecycle.repository";
import { QrPaymentRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/qr-payment.repository";
import {
  checkoutPaymentMode,
  getCheckoutUrls,
  getProviderRuntime,
  paymentFinalizationRuntime,
} from "@deskohub/workspace-backend/features/checkout/checkout-payment-runtime";
import {
  authorizeMockPaymentRpc,
  processMockPaymentWebhookRpc,
} from "@deskohub/workspace-backend/features/checkout/mock-payment-rpc";
import { enqueueCollectedHoldCleanup } from "@deskohub/workspace-backend/features/checkout/prepare-pay-state-runtime";
import { HostFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/host-feature-flag-sources";
import { StandaloneFeatureFlagSourcesLayer } from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
import { makePassPurchaseFulfillment } from "@deskohub/workspace-backend/features/passes/backend/pass-purchase-fulfillment";
import { exchangeCapability } from "@deskohub/workspace-backend/features/reservation/backend/exchange-capability";
import { WorkspaceReservationRepository } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.repository";
import type { WorkspaceReservationDetails } from "@deskohub/workspace-backend/features/reservation/backend/workspace-reservation.service";
import { ReservationInvitations } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitations.service";
import { ReservationInvitees } from "@deskohub/workspace-backend/features/reservation-invitees/backend/reservation-invitees.service";
import { WorkspaceServerAnalyticsLayer } from "@deskohub/workspace-backend/shared/backend/analytics/workspace-server-analytics";
import { WorkspaceEmailLayer } from "@deskohub/workspace-backend/shared/backend/config/email.config";
import { QueuePublisher } from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { workspaceQueueTopics } from "@deskohub/workspace-backend/shared/backend/queue/workspace-queue-topics";
import { StandaloneBackendHost } from "@deskohub/workspace-backend/standalone-backend-host";
import { LatePaymentRecoveryWorkerLive } from "@deskohub/workspace-backend/workers/late-payment-recovery-live";
import { WorkerPassPurchaseReconciliationLive } from "@deskohub/workspace-backend/workers/pass-purchase-reconciliation-live";
import { WorkerReservationFulfillmentLive } from "@deskohub/workspace-backend/workers/reservation-fulfillment-live";
import {
  type PreviewRole,
  previewPaymentQueues,
  previewServiceOrigin,
  taggedCloudRunOrigin,
} from "@deskohub/workspace-cloud-run/preview-generation";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { discountQuoteCodec } from "@deskohub/workspace-domain/features/discounts/contracts";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { unlimitedAccessTokenQueryParam } from "@deskohub/workspace-domain/features/passes/unlimited-access";
import {
  reservationIdForOrder,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { reservationInviteeIdSchema } from "@deskohub/workspace-domain/features/reservation-invitees/reservation-invitee";
import { InviteeEmail } from "@deskohub/workspace-domain/features/reservation-invitees/reservation-people";
import { moneyCodec } from "@deskohub/workspace-domain/shared/money/money";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  type PreviewTarget,
  previewRoles,
  previewServiceProps,
  previewWorkerTag,
} from "@deskohub/workspace-infrastructure/src/preview/preview-services";
import { CapabilityExchange } from "@deskohub/workspace-rpc";
import { ConfigProvider, Duration, Effect, Exit, Layer, Schema } from "effect";
import {
  holdCleanupTarget,
  manualPreviewDeployments,
  manualPreviewTarget,
  manualPreviewWorkerInvokers,
  paymentTarget,
  providerTarget,
  publishFromTemplate,
} from "./preview-service-templates.test-utils";
import { ReservationHoldCleanupLive } from "./reservation-hold-cleanup-routes";

// The manual sandbox preview's API, as the backend preview workflow deploys it.
const target = manualPreviewTarget;
const { publicOrigin } = target;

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
          runtime: paymentFinalizationRuntime({
            provider: mode,
            publisher: Layer.mock(QueuePublisher)({}),
            analytics: Layer.mock(CheckoutAnalytics)({}),
            fulfillReservation: "queued",
          }),
          checkout: getCheckoutUrls,
        }).pipe(Effect.provide(database.layer))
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
            runtime.layer.pipe(
              Layer.provide(
                Layer.mergeAll(
                  database.layer,
                  Layer.mock(WorkspaceReservationRepository)({}),
                  Layer.mock(PaymentLifecycleRepository)({}),
                  Layer.mock(LatePaymentRecoveryRepository)({})
                )
              )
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
          Layer.mock(QueuePublisher)({}),
          Layer.succeed(HostFeatureFlagSources, async () => {
            throw new Error("A refused payment reads no flags.");
          })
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

const workerInvokers = manualPreviewWorkerInvokers;
const paymentPublications = [
  {
    topic: "workspace-paid-fulfillment",
    publication: paidFulfillmentTopic.publish({
      orderId: reservationIdForOrder(orderId),
    }),
  },
  {
    topic: "workspace-late-payment-recovery",
    publication: latePaymentRecoveryTopic.publish({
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
        const { requests, result } = await publishFromTemplate(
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
      const { requests, result } = await publishFromTemplate(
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

/**
 * A role's container environment with a synthetic value per secret version,
 * so roles that reference the same version read the same value. Values a
 * runtime parses take a well-formed synthetic shape.
 */
const resolvedEnvironment = (
  role: PreviewRole,
  deployment: PreviewTarget
): Record<string, string> => {
  const [container] = previewServiceProps(role, deployment).template.containers;
  return Object.fromEntries(
    (container?.env ?? []).flatMap((variable) => {
      if ("value" in variable) {
        return variable.value === undefined
          ? []
          : [[variable.name, variable.value]];
      }
      const { secret, version } = variable.valueSource.secretKeyRef;
      const seed = `${secret}:${version}`;
      const synthetic: Record<string, string> = {
        DATABASE_URL: "postgresql://synthetic:synthetic@127.0.0.1:1/synthetic",
        DOTYPOS_API_URL: "https://dotypos.invalid",
        CHECKOUT_PAY_STATE_KEYS: `preview:${createHash("sha256").update(seed).digest("base64url")}`,
      };
      return [[variable.name, synthetic[variable.name] ?? `synthetic-${seed}`]];
    })
  );
};

const buildOn = <A, E>(
  environment: Record<string, string>,
  layer: Layer.Layer<A, E, Layer.Success<typeof StandaloneBackendHost>>
) =>
  Effect.runPromiseExit(
    Effect.scoped(
      Layer.build(layer.pipe(Layer.provide(StandaloneBackendHost)))
    ).pipe(
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown(environment))
      )
    )
  );

/** Builds the layers the workers' payment routes build per task or sweep. */
const workerPaymentBuilds = {
  "paid fulfillment": (environment: Record<string, string>) =>
    buildOn(environment, WorkerReservationFulfillmentLive),
  "late payment recovery": (environment: Record<string, string>) =>
    buildOn(
      environment,
      LatePaymentRecoveryWorkerLive.pipe(
        Layer.provide(WorkerReservationFulfillmentLive),
        Layer.provide(StandaloneFeatureFlagSourcesLayer)
      )
    ),
  "pass purchase reconciliation": (environment: Record<string, string>) =>
    buildOn(environment, WorkerPassPurchaseReconciliationLive),
};

const activeSnapshotKey = (environment: Record<string, string>) =>
  Effect.runPromise(
    Effect.flatMap(AccountingSnapshotKeyService, (keys) => keys.getActive).pipe(
      Effect.provide(
        Layer.merge(
          AccountingSnapshotKeyService.Default,
          ConfigProvider.layer(ConfigProvider.fromUnknown(environment))
        )
      )
    )
  );

test.each(["tasks-worker", "scheduler-worker"] as const)(
  "the manual preview %s template builds every paid order runtime and resolves the API's active accounting key",
  async (role) => {
    const environment = resolvedEnvironment(role, paymentTarget);
    for (const [name, build] of Object.entries(workerPaymentBuilds)) {
      const exit = await build(environment);
      expect({ name, exit: exit._tag }).toEqual({ name, exit: "Success" });
    }
    const apiKey = await activeSnapshotKey(
      resolvedEnvironment("api", paymentTarget)
    );
    expect(await activeSnapshotKey(environment)).toEqual(apiKey);
    expect(environment.CHECKOUT_PAY_STATE_KEYS).toBe(
      resolvedEnvironment("api", paymentTarget).CHECKOUT_PAY_STATE_KEYS
    );
  }
);

test.each(["tasks-worker", "scheduler-worker"] as const)(
  "the manual preview %s template without the payment queue opt-in carries no checkout keys of the API",
  async (role) => {
    const { paymentQueues: _optIn, ...withoutQueues } = paymentTarget;
    const environment = resolvedEnvironment(role, withoutQueues);
    expect(Object.keys(environment)).not.toContain("CHECKOUT_PAY_STATE_KEYS");
    expect(
      Object.keys(environment).filter((name) =>
        name.startsWith("ACCOUNTING_DOCUMENT_SNAPSHOT_")
      )
    ).toEqual([]);
    const exit = await buildOn(environment, WorkerReservationFulfillmentLive);
    expect(exit._tag).toBe("Failure");
  }
);

/** The API's booking and retry enqueue a cleanup at the hold's expiry. */
const scheduleHoldCleanup = (reservationHoldExpiresAt: Temporal.Instant) =>
  Effect.flatMap(ReservationHoldCleanupScheduleService, (schedule) =>
    schedule.enqueueCleanup({
      orderId: workspaceReservationIdSchema.make(
        reservationIdForOrder(orderId)
      ),
      reservationHoldExpiresAt,
    })
  ).pipe(Effect.provide(ReservationHoldCleanupScheduleService.Default));

test.each(previewRoles)(
  "the manual preview %s refuses hold cleanup without the hold cleanup queue opt-in",
  async (role) => {
    for (const deployment of [target, providerTarget, paymentTarget]) {
      const { requests, result } = await publishFromTemplate(
        role,
        deployment,
        scheduleHoldCleanup(Temporal.Now.instant().add({ minutes: 15 }))
      );
      expect(result._tag).toBe("Failure");
      expect(requests).toEqual([]);
    }
  }
);

test("a refused hold cleanup leaves the manual preview API's checkout to the reservation-holds sweep", async () => {
  const { requests, result } = await publishFromTemplate(
    "api",
    paymentTarget,
    enqueueCollectedHoldCleanup([
      {
        orderId: workspaceReservationIdSchema.make(
          reservationIdForOrder(orderId)
        ),
        reservationHoldExpiresAt: Temporal.Now.instant().add({ minutes: 15 }),
      },
    ])
  );
  expect(result._tag).toBe("Success");
  expect(requests).toEqual([]);
});

test("the manual preview API template schedules hold cleanup at the hold's expiry on the dedicated queue and tagged tasks worker", async () => {
  const audience = previewServiceOrigin("tasks-worker");
  const worker = taggedCloudRunOrigin(
    audience,
    previewWorkerTag(holdCleanupTarget)
  );
  const expiresAt = Temporal.Now.instant().add({ minutes: 15 });
  const { requests, result } = await publishFromTemplate(
    "api",
    holdCleanupTarget,
    scheduleHoldCleanup(expiresAt)
  );
  expect(result._tag).toBe("Success");
  expect(requests).toMatchObject([
    {
      endpoint:
        "https://cloudtasks.googleapis.com/v2/projects/deskohub-workspace-sandbox/locations/europe-west1/queues/workspace-reservation-hold-cleanup-preview/tasks",
      body: {
        task: {
          httpRequest: {
            url: `${worker}${workspaceQueueTopics["workspace-reservation-hold-cleanup"]}`,
            oidcToken: { audience, serviceAccountEmail: workerInvokers.tasks },
          },
        },
      },
    },
  ]);
  // Cloud Tasks holds the task until the hold expires, rounded up to a second.
  const { task } = Schema.decodeUnknownSync(
    Schema.Struct({ task: Schema.Struct({ scheduleTime: Schema.String }) })
  )(requests[0]?.body);
  const delay = Temporal.Instant.from(task.scheduleTime).since(expiresAt);
  // Cloud Tasks takes whole milliseconds.
  expect(delay.total("milliseconds")).toBeGreaterThan(-1);
  expect(delay.total("seconds")).toBeLessThan(2);
});

test.each(["tasks-worker", "scheduler-worker"] as const)(
  "the manual preview %s never schedules hold cleanup, even with the opt-in",
  async (role) => {
    const { requests, result } = await publishFromTemplate(
      role,
      holdCleanupTarget,
      scheduleHoldCleanup(Temporal.Now.instant().add({ minutes: 15 }))
    );
    expect(result._tag).toBe("Failure");
    expect(requests).toEqual([]);
  }
);

test("the manual preview tasks worker template builds the hold cleanup runtime with the API's checkout keys", async () => {
  const environment = resolvedEnvironment("tasks-worker", holdCleanupTarget);
  const exit = await buildOn(environment, ReservationHoldCleanupLive);
  expect(exit._tag).toBe("Success");
  const api = resolvedEnvironment("api", holdCleanupTarget);
  expect(environment.CHECKOUT_PAY_STATE_KEYS).toBe(api.CHECKOUT_PAY_STATE_KEYS);
  expect(await activeSnapshotKey(environment)).toEqual(
    await activeSnapshotKey(api)
  );
  // Without the worker providers the runtime has no Dotypos to release with.
  // Run in a fresh process so the process-wide shared ContainerDotypos from
  // earlier builds in this process cannot mask missing Dotypos configuration.
  const withoutProvidersEnvironment = resolvedEnvironment("tasks-worker", {
    ...target,
    workerInvokers,
  });
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      `
        import { Effect, Exit, Layer } from "effect";
        import { ReservationHoldCleanupLive } from ${JSON.stringify(new URL("./reservation-hold-cleanup-routes.ts", import.meta.url).pathname)};
        const exit = await Effect.runPromiseExit(Effect.scoped(Layer.build(ReservationHoldCleanupLive)));
        process.exit(Exit.isFailure(exit) ? 0 : 1);
      `,
    ],
    {
      env: { PATH: process.env.PATH ?? "", ...withoutProvidersEnvironment },
      stderr: "pipe",
    }
  );
  const [exitCode, stderr] = await Promise.all([
    child.exited,
    new Response(child.stderr).text(),
  ]);
  expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
});

// The manual preview's synthetic paid reservation with one invited person.
const paidReservation: WorkspaceReservationDetails = {
  id: workspaceReservationIdSchema.make(reservationIdForOrder(orderId)),
  dotyposCustomerId: DotyposCustomerIdSchema.make("synthetic-customer"),
  authorAccountId: customerAccountIdSchema.make("synthetic-author"),
  reservationDetails: { kind: "cowork", entryTier: "basic", coffee: false },
  locale: "en-US",
  dotyposReservationId: DotyposReservationIdSchema.make("synthetic-hold"),
  customer: {
    id: DotyposCustomerIdSchema.make("synthetic-customer"),
    _cloudId: DotyposCloudIdSchema.make("synthetic-cloud"),
    firstName: "Synthetic",
    lastName: "Customer",
    email: testEmailAddress("preview-paid-customer"),
    points: null,
    flags: "0",
    display: true,
    deleted: false,
  },
  reservedFrom: Temporal.Instant.from("2099-06-01T08:00:00Z"),
  reservedUntil: Temporal.Instant.from("2099-06-01T16:00:00Z"),
  providerStatus: "CONFIRMED",
  seats: 2,
  placement: {},
};
const invitee = {
  id: reservationInviteeIdSchema.make("synthetic-invitee"),
  reservationId: paidReservation.id,
  position: 0,
  email: InviteeEmail.make(testEmailAddress("preview-invitee")),
  lastInvitationSentAt: null,
  invitationSendCount: 0,
};

/**
 * Runs `send` on a role's template configuration with the role's real email
 * delivery, recording what each send carried and how it was delivered.
 */
const deliverOn = async <E>(
  environment: Record<string, string>,
  send: Effect.Effect<unknown, E, EmailServiceTag | EmailConfigTag>
) => {
  const sent: { message: EmailMessage; result: EmailSendResult }[] = [];
  // Synchronous path builders start a separate Effect runtime. Its default
  // provider may already have captured the environment in an earlier test.
  const defaults = Effect.runSync(ConfigProvider.ConfigProvider);
  const roleConfig = ConfigProvider.fromUnknown(environment);
  const lookup = spyOn(defaults, "load").mockImplementation(roleConfig.load);
  const exit = await Effect.gen(function* () {
    const email = yield* EmailServiceTag;
    const recording = EmailServiceTag.of({
      ...email,
      send: (message) =>
        email
          .send(message)
          .pipe(
            Effect.tap((result) =>
              Effect.sync(() => sent.push({ message, result }))
            )
          ),
    });
    yield* send.pipe(Effect.provideService(EmailServiceTag, recording));
  })
    .pipe(
      Effect.provide(
        WorkspaceEmailLayer.pipe(
          Layer.provideMerge(WorkspaceServerAnalyticsLayer),
          Layer.provideMerge(ConfigProvider.layer(roleConfig))
        )
      ),
      Effect.runPromiseExit
    )
    .finally(() => lookup.mockRestore());
  return { exit, sent };
};

/**
 * Sends the paid reservation emails and the invitation through a role's
 * template configuration, with the real templates.
 */
const sendReservationLinks = (environment: Record<string, string>) =>
  deliverOn(
    environment,
    Effect.gen(function* () {
      const emails = yield* WorkspaceReservationEmailService;
      yield* emails.sendPaidReservationEmails({
        author: null,
        reservation: paidReservation,
        customerEmailLocale: "en-US",
      });
      const invitations = yield* ReservationInvitations;
      const mailer = yield* EmailServiceTag;
      yield* mailer.send(
        yield* invitations.renderNotice({
          reservation: paidReservation,
          invitee,
          kind: "invitation",
          noticeId: "synthetic-notice",
        })
      );
    }).pipe(
      Effect.provide(
        WorkspaceReservationEmailService.Default.pipe(
          Layer.provideMerge(ReservationInvitations.Default),
          Layer.provideMerge(
            Layer.mergeAll(
              WorkspaceCheckoutNetworkDetailsService.Default,
              Layer.mock(CustomerEmailLocaleService, {
                byDotyposCustomer: () => Effect.succeed({ kind: "guest" }),
              }),
              Layer.mock(ReservationInvitees, {}),
              Layer.mock(WorkspaceReservationRepository, {
                findById: () => Effect.succeed(null),
              })
            )
          )
        )
      )
    )
  );

/** The query parameter that carries each capability kind's token. */
const capabilityTokenParams = [
  ["accessToken", "reservation-access"],
  ["invitationToken", "invitation"],
  [unlimitedAccessTokenQueryParam, "unlimited-pass"],
] as const;

/** Every capability link a message carries, as the API's exchange takes it. */
const capabilityLinks = (message: EmailMessage) =>
  [...new Set(message.html?.match(/https:\/\/[^"\s<>]+/g) ?? [])]
    .map((href) => new URL(href.replaceAll("&amp;", "&")))
    .flatMap((url) => {
      const [, locale, , , orderId] = url.pathname.split("/");
      return capabilityTokenParams.flatMap(([param, kind]) => {
        const token = url.searchParams.get(param);
        return token
          ? [{ url, exchange: { kind, token, locale, orderId } }]
          : [];
      });
    });

/** Exchanges a link's token on a role's configuration, as the API RPC does. */
const exchangeOn = (environment: Record<string, string>, exchange: unknown) =>
  Effect.runPromiseExit(
    Schema.decodeUnknownEffect(CapabilityExchange)(exchange).pipe(
      Effect.flatMap(exchangeCapability),
      Effect.provide(
        ConfigProvider.layer(ConfigProvider.fromUnknown(environment))
      )
    )
  );

test.each(["tasks-worker", "scheduler-worker"] as const)(
  "the manual preview %s signs reservation and invitation links the API opens, delivered only to Console",
  async (role) => {
    const worker = resolvedEnvironment(role, paymentTarget);
    const api = resolvedEnvironment("api", paymentTarget);
    expect(worker.RESERVATION_ACCESS_TOKEN_SECRET).toBe(
      api.RESERVATION_ACCESS_TOKEN_SECRET
    );
    // The worker never sends real mail: no email key, so Console only.
    expect(Object.keys(worker)).not.toContain("EMAIL_API_KEY");
    const { exit, sent } = await sendReservationLinks(worker);
    assert(Exit.isSuccess(exit), "Expected the worker to send every link");
    expect(
      sent.every(({ result }) => isConsoleEmailDeliveryId(result.id))
    ).toBe(true);
    const links = sent.flatMap(({ message }) => capabilityLinks(message));
    expect(
      links.map(({ url, exchange }) => [
        url.origin,
        url.pathname,
        exchange.kind,
      ])
    ).toEqual([
      [
        publicOrigin,
        `/en-US/reservation/access/${paidReservation.id}`,
        "reservation-access",
      ],
      [
        publicOrigin,
        `/en-US/reservation/invoice/${paidReservation.id}`,
        "reservation-access",
      ],
      [
        publicOrigin,
        `/en-US/reservation/access/${paidReservation.id}`,
        "invitation",
      ],
    ]);
    for (const { exchange } of links) {
      const opened = await exchangeOn(api, exchange);
      expect({ exchange: exchange.kind, opened: opened._tag }).toEqual({
        exchange: exchange.kind,
        opened: "Success",
      });
      // A different version of the secret does not open the worker's links.
      const rotated = await exchangeOn(
        resolvedEnvironment("api", {
          ...paymentTarget,
          capabilitySigningVersion: "44",
        }),
        exchange
      );
      expect(rotated._tag).toBe("Failure");
    }
  }
);

test.each(["tasks-worker", "scheduler-worker"] as const)(
  "the manual preview %s without the payment queue opt-in signs no reservation links",
  async (role) => {
    const { paymentQueues: _optIn, ...withoutQueues } = paymentTarget;
    const worker = resolvedEnvironment(role, withoutQueues);
    expect(Object.keys(worker)).not.toContain(
      "RESERVATION_ACCESS_TOKEN_SECRET"
    );
    expect(
      resolvedEnvironment("api", withoutQueues).RESERVATION_ACCESS_TOKEN_SECRET
    ).toBeDefined();
    // The links are built before delivery, so nothing reaches Console.
    const { exit, sent } = await sendReservationLinks(worker);
    expect(exit._tag).toBe("Failure");
    expect(sent).toEqual([]);
  }
);

// The manual preview's synthetic Unlimited pass, bought for the buyer
// themselves, paid and with its days confirmed: the scheduler's pass-purchase
// reconciliation retries its fulfillment until the confirmation goes out.
const unlimitedOrderId = orderIdSchema.make(
  "01a24fb1-f37f-75c0-a1e4-8189ed2a94cc"
);
const unlimitedBuyer = customerAccountIdSchema.make("synthetic-pass-buyer");
const unlimitedAttemptId = paymentAttemptIdSchema.make(
  "01a24fb1-f37f-75c0-a1e4-8189ed2a94cd"
);
const unlimitedPaidAt = Temporal.Instant.from("2099-05-30T12:00:00Z");
const unlimitedSubtotal = Schema.decodeSync(moneyCodec)({
  value: 350000,
  exponent: 2,
  currency: "CZK",
});
const unlimitedQuote = {
  product: { kind: "unlimited", tier: "open-space" },
  discountableSubtotal: unlimitedSubtotal,
  discounts: [],
  totalDiscount: { ...unlimitedSubtotal, value: 0 },
  discountedSubtotal: unlimitedSubtotal,
} as const;
const unlimitedPurchase: typeof passPurchases.$inferSelect = {
  id: unlimitedOrderId,
  product: "unlimited",
  tier: "open-space",
  buyerAccountId: unlimitedBuyer,
  holderAccountId: unlimitedBuyer,
  entryCount: null,
  unlimitedCoffee: false,
  unlimitedMonitorOption: null,
  holdsExpireAt: null,
  status: "active",
  validFrom: plainDateStringSchema.make("2099-06-01"),
  validUntil: plainDateStringSchema.make("2099-06-30"),
  accessEndsOn: null,
  buyerConfirmationDeliveredAt: null,
  quote: unlimitedQuote,
  locale: "en-US",
  createdAt: unlimitedPaidAt,
  giftIssuedAt: null,
  giftClaimedAt: null,
  holderVersion: 0,
  renewsPassId: null,
  autoRenew: false,
  renewalAgreementId: null,
  renewedDeskName: null,
};
const unlimitedOrder: typeof orders.$inferSelect = {
  id: unlimitedOrderId,
  kind: "pass-purchase",
  correlationId:
    "01a24fb1-f37f-75c0-a1e4-8189ed2a94ce" as (typeof orders.$inferSelect)["correlationId"],
  dotyposCustomerId: DotyposCustomerIdSchema.make("synthetic-pass-customer"),
  paymentState: "paid",
  fulfillmentState: "not_started",
  activePaymentAttemptId: unlimitedAttemptId,
  paidAt: unlimitedPaidAt,
  fulfilledAt: null,
  fulfillmentFailedAt: null,
  fulfillmentFailureCode: null,
  createdAt: unlimitedPaidAt,
  updatedAt: unlimitedPaidAt,
};
const unlimitedSnapshot = Schema.decodeSync(
  passPurchaseAccountingSnapshotSchema
)({
  orderId: unlimitedOrderId,
  dotyposCustomerId: unlimitedOrder.dotyposCustomerId,
  locale: "en-US",
  supplier: workspaceAccountingSupplier,
  buyer: { kind: "person", legalName: "Synthetic Buyer" },
  billing: { purpose: "personal", invoice: "none" },
  delivery: { email: testEmailAddress("preview-pass-buyer") },
  product: { kind: "unlimited", tier: "open-space" },
  serviceDate: "2099-06-01",
  quote: Schema.encodeSync(discountQuoteCodec)(unlimitedQuote),
});

/** Full rows for the synthetic buyer's purchase and an empty gift lookup. */
const unlimitedPurchaseRows = (text: string) => {
  if (/from "orders" inner join "pass_purchases"/.test(text))
    return [
      [
        ...rowValues(orders, unlimitedOrder),
        ...rowValues(passPurchases, unlimitedPurchase),
      ],
    ];
  if (/^select .* from "pass_purchases"/.test(text))
    return [rowValues(passPurchases, unlimitedPurchase)];
  if (/from "auth"\."user"/.test(text))
    return [[testEmailAddress("preview-pass-buyer")]];
  return [];
};

/**
 * Retries the synthetic purchase's fulfillment as the reconciliation does,
 * through the real pass fulfillment and confirmation template, with the
 * role's template configuration and real email delivery.
 */
const fulfillUnlimitedPurchase = async (environment: Record<string, string>) =>
  deliverOn(
    environment,
    Effect.flatMap(makePassPurchaseFulfillment, (fulfill) =>
      fulfill(unlimitedOrderId)
    ).pipe(
      Effect.provide(
        Layer.mergeAll(
          (await makeRecordingWorkspaceDatabase(unlimitedPurchaseRows)).layer,
          Layer.succeed(
            WorkspaceDatabaseAdvisoryLock,
            WorkspaceDatabaseAdvisoryLock.of({
              withTransactionPermit: (effect) => effect,
              withLock: (_key, effect) => effect,
              withLocks: (_keys, effect) => effect,
            })
          ),
          Layer.mock(CustomerAccountSections, {}),
          Layer.mock(AccountingDocumentSnapshots, {
            findPassPurchase: () => Effect.succeed(unlimitedSnapshot),
          }),
          // No invoice was requested.
          Layer.mock(InvoiceRepository, {
            issueEntryPack: () => Effect.succeed(null),
          }),
          Layer.mock(InvoiceEmailDeliveryService, {}),
          Layer.mock(InvoiceEmailDeliveryRepository, {})
        )
      )
    )
  );

test.each(["tasks-worker", "scheduler-worker"] as const)(
  "the manual preview %s signs the Unlimited pass purchase link the API opens, delivered only to Console",
  async (role) => {
    const worker = resolvedEnvironment(role, paymentTarget);
    const api = resolvedEnvironment("api", paymentTarget);
    expect(worker.RESERVATION_ACCESS_TOKEN_SECRET).toBe(
      api.RESERVATION_ACCESS_TOKEN_SECRET
    );
    expect(Object.keys(worker)).not.toContain("EMAIL_API_KEY");
    const { exit, sent } = await fulfillUnlimitedPurchase(worker);
    assert(Exit.isSuccess(exit), "Expected the worker to fulfill the pass");
    expect(sent.map(({ message }) => message.to)).toEqual([
      { email: testEmailAddress("preview-pass-buyer") },
    ]);
    expect(
      sent.every(({ result }) => isConsoleEmailDeliveryId(result.id))
    ).toBe(true);
    const links = sent.flatMap(({ message }) => capabilityLinks(message));
    expect(
      links.map(({ url, exchange }) => [
        url.origin,
        url.pathname,
        exchange.kind,
      ])
    ).toEqual([
      [
        publicOrigin,
        `/en-US/reservation/access/${unlimitedOrderId}`,
        "unlimited-pass",
      ],
    ]);
    for (const { exchange } of links) {
      const opened = await exchangeOn(api, exchange);
      expect(opened._tag).toBe("Success");
      const rotated = await exchangeOn(
        resolvedEnvironment("api", {
          ...paymentTarget,
          capabilitySigningVersion: "44",
        }),
        exchange
      );
      expect(rotated._tag).toBe("Failure");
    }
  }
);

test.each(["tasks-worker", "scheduler-worker"] as const)(
  "the manual preview %s without the payment queue opt-in sends no Unlimited pass purchase link",
  async (role) => {
    const { paymentQueues: _optIn, ...withoutQueues } = paymentTarget;
    const { exit, sent } = await fulfillUnlimitedPurchase(
      resolvedEnvironment(role, withoutQueues)
    );
    // The link is signed before delivery, so nothing reaches Console.
    expect(exit).toMatchObject({
      _tag: "Failure",
      cause: { reasons: [{ error: { _tag: "ReservationAccessTokenError" } }] },
    });
    expect(sent).toEqual([]);
  }
);

const fioAccountKey = createHash("sha256")
  .update("synthetic-preview-fio-account")
  .digest("hex");
const fioDeliveryId = "0b5c8f1e-3d4a-4b6c-9e8f-1a2b3c4d5e6f";

/** The checkout wake and the poller's delayed requeue. */
const fioPollPublications = {
  "checkout wake": publishFioPollJob({
    accountKey: fioAccountKey,
    deliveryId: fioDeliveryId,
  }),
  "delayed requeue": publishFioPollJob(
    { accountKey: fioAccountKey, deliveryId: fioDeliveryId, windowDays: 1 },
    Duration.seconds(35)
  ),
};

test.each(previewRoles)(
  "the manual preview %s template refuses every Fio poll publication before any request",
  async (role) => {
    for (const deployment of manualPreviewDeployments) {
      for (const [name, publication] of Object.entries(fioPollPublications)) {
        const { requests, result } = await publishFromTemplate(
          role,
          deployment,
          publication
        );
        expect({ name, result: result._tag, requests }).toEqual({
          name,
          result: "Failure",
          requests: [],
        });
      }
    }
  }
);

test.each(previewRoles)(
  "the manual preview %s template leaves Fio QR payments off with no receiving accounts",
  async (role) => {
    for (const deployment of manualPreviewDeployments) {
      const environment = resolvedEnvironment(role, deployment);
      expect(
        Object.keys(environment).filter((name) => name.startsWith("FIO_"))
      ).toEqual([]);
      const accounts = await Effect.runPromise(
        Effect.service(FioAccounts).pipe(
          Effect.provide(
            FioAccounts.Default.pipe(
              Layer.provide(
                ConfigProvider.layer(ConfigProvider.fromUnknown(environment))
              )
            )
          )
        )
      );
      expect(accounts.getDefaultReceivingAccount()).toBeUndefined();
      expect(accounts.getReceivingAccount(fioAccountKey)).toBeUndefined();
      expect(
        accounts.getReceivingAccountDisplay(fioAccountKey)
      ).toBeUndefined();
    }
  }
);

test("the manual preview tasks worker's Fio poller stops before the bank without receiving accounts", async () => {
  const environment = resolvedEnvironment("tasks-worker", holdCleanupTarget);
  const database = await makeRecordingWorkspaceDatabase();
  const reads: unknown[] = [];
  const updates: unknown[] = [];
  const published: unknown[] = [];
  const poll = {
    accountKey: fioAccountKey,
    firstDemandDate: "2026-12-01",
    coveredThrough: null,
    deliveryId: fioDeliveryId,
    deliveryExpiresAt: null,
    readId: null,
    readNotBefore: null,
  };
  const poller = FioAccountPoller.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        database.layer,
        FioAccounts.Default,
        Layer.mock(FioAccountPollRepository, {
          lockDelivery: () => Effect.succeed(poll),
          currentTime: () => Effect.succeed(Temporal.Now.instant()),
          update: (_key, changes) =>
            Effect.sync(() => {
              updates.push(changes);
            }),
        }),
        Layer.mock(QrPaymentRepository, {
          hasPayableAttempts: () => Effect.succeed(true),
        }),
        Layer.mock(FioPaymentSettlementService, {}),
        Layer.mock(FioMovements, {
          readPeriod: (period) =>
            Effect.sync(() => {
              reads.push(period);
              return [];
            }),
        }),
        Layer.succeed(QueuePublisher, {
          publish: (publication) =>
            Effect.sync(() => {
              published.push(publication);
              return "published" as const;
            }),
        })
      )
    )
  );
  const exit = await Effect.runPromiseExit(
    Effect.flatMap(FioAccountPoller, (fio) =>
      fio.consume({ accountKey: fioAccountKey, deliveryId: fioDeliveryId })
    ).pipe(
      Effect.provide(
        poller.pipe(
          Layer.provide(
            ConfigProvider.layer(ConfigProvider.fromUnknown(environment))
          )
        )
      )
    )
  );
  expect(exit).toMatchObject({
    _tag: "Failure",
    cause: {
      reasons: [
        {
          error: {
            _tag: "FioPollUnavailable",
            reason: "account_unconfigured",
          },
        },
      ],
    },
  });
  expect(reads).toEqual([]);
  expect(updates).toEqual([]);
  expect(published).toEqual([]);
});
