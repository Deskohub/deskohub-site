import { StandaloneHostFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
import "@/shared/testing/workspace-test-env";
import "@/shared/testing/deployment-config.test-utils";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import { testEmailAddress } from "@deskohub/test-email";
import { WorkspaceDatabaseAdvisoryLock } from "@deskohub/workspace-backend/db/postgres-advisory-lock";
import { HostedPaymentRefunds } from "@deskohub/workspace-backend/features/administration/payment-administration-provider";
import { PaymentRefundService } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-refund.service";
import {
  forbidCheckoutNetwork,
  refusedCheckoutProviders,
  withNexiCredentials,
} from "@deskohub/workspace-backend/features/checkout/checkout-payment-host.test-utils";
import {
  authorizeMockPaymentRpc,
  decideMockPaymentRpc,
  processMockPaymentWebhookRpc,
} from "@deskohub/workspace-backend/features/checkout/mock-payment-rpc";
import { collectQueuePublications } from "@deskohub/workspace-backend/shared/backend/queue/collected-queue-publisher";
import type { QueuePublication } from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import {
  type PreviewExternalProviders,
  previewExternalProviders,
} from "@deskohub/workspace-backend/shared/preview-external-providers";
import { makePreviewHarness } from "@deskohub/workspace-backend/shared/preview-external-providers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { paymentAttemptIdSchema } from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { MockPaymentWebhookRefused } from "@deskohub/workspace-rpc";
import { eq, sql } from "drizzle-orm";
import { Effect, Exit, Layer } from "effect";

import type { WorkspaceDatabase } from "@/db/database.service";
import {
  paymentAttempts,
  webhookEvents,
  workspaceReservations,
} from "@/db/schema";
import { mockPaymentSessions } from "@/db/schema/mock-payment-sessions";
import {
  readMockHostedPaymentPage,
  submitMockHostedPaymentDecision,
} from "@/features/checkout/backend/payment/mock-hosted-payment-route.server";
import {
  authorizeMockPaymentSession,
  makeMockPaymentProvider,
} from "@/features/checkout/backend/payment/mock-payment-provider";
import type { PaymentSessionInput } from "@/features/checkout/backend/payment/payment-provider";
import {
  resetDeploymentConfig,
  setDeploymentConfig,
  withTestDeploymentConfig,
} from "@/shared/testing/deployment-config.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { createWorkspacePostgresSuiteDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { GET, POST } from "./route";

const database = await createWorkspacePostgresSuiteDatabase(
  "mock_payment_provider"
);

const preview = await import("@/shared/rpc/workspace-backend-preview.server");
const localCheckoutBackend = preview.checkoutBackend;
const rpc = await import("@/shared/rpc/workspace-rpc-client.server");
let useRpc = false;
let rpcBackendConfig: Settings = { WORKSPACE_DEPLOYMENT_STAGE: "preview" };
let rpcBackendProviders: Layer.Layer<PreviewExternalProviders> | undefined;

mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...preview,
  checkoutBackend: Effect.suspend(() =>
    useRpc
      ? Effect.succeed({ transport: "rpc" as const, preview: undefined })
      : localCheckoutBackend
  ),
}));
type MockPaymentClient = Pick<
  Effect.Success<
    ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
  >,
  "authorizeMockPayment" | "decideMockPayment"
>;
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpc,
  withWorkspaceRpcClient: (
    _caller: Parameters<typeof rpc.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpc.withWorkspaceRpcClient>[1],
    run: (client: MockPaymentClient) => unknown
  ) => {
    if (!database || !useRpc) throw new Error("Unexpected RPC call.");
    const backend = <A, E>(effect: Effect.Effect<A, E, WorkspaceDatabase>) =>
      effect.pipe(
        Effect.provide(
          Layer.mergeAll(
            database.layer,
            configured(rpcBackendConfig),
            rpcBackendProviders ?? Layer.empty
          )
        )
      );
    return run({
      authorizeMockPayment: (input) => backend(authorizeMockPaymentRpc(input)),
      decideMockPayment: (input) => backend(decideMockPaymentRpc(input)),
    });
  },
}));

const input: PaymentSessionInput = {
  amount: { value: 30_000, exponent: 2, currency: "CZK" },
  customer: {
    name: "Synthetic Customer",
    email: testEmailAddress("delivered+mock-provider-checkout"),
  },
  locale: "en-US",
  correlationId: "fixture-checkout",
  resultUrl: "https://checkout.example.test/en/checkout/pay/return/order",
  cancelUrl:
    "https://checkout.example.test/en/checkout/pay/return/order?outcome=cancelled",
  notificationUrl: "https://checkout.example.test/api/checkout/mock-webhook",
};

describe.skipIf(!database)("Mock payments on disposable Postgres", () => {
  if (!database) return;

  forbidCheckoutNetwork();

  beforeEach(() => {
    useRpc = false;
    rpcBackendConfig = { WORKSPACE_DEPLOYMENT_STAGE: "preview" };
    rpcBackendProviders = undefined;
    setDeploymentConfig({
      VERCEL_ENV: "preview",
      VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-test-protection",
    });
  });
  afterEach(() => {
    useRpc = false;
    rpcBackendConfig = { WORKSPACE_DEPLOYMENT_STAGE: "preview" };
    rpcBackendProviders = undefined;
    resetDeploymentConfig();
  });
  afterAll(() => database.close());

  const run = <A, E>(effect: Effect.Effect<A, E, WorkspaceDatabase>) =>
    Effect.runPromise(
      effect.pipe(Effect.provide(database.layer), withTestDeploymentConfig)
    );

  const createSession = async () => {
    const adapter = await run(makeMockPaymentProvider);
    const session = await run(
      adapter
        .prepareSession(input)
        .pipe(Effect.flatMap((value) => value.create))
    );
    const reference = {
      providerOrderId: session.providerOrderId,
      correlationId: input.correlationId,
    };
    const verify = () =>
      run(
        adapter.verify({
          ...reference,
          amount: input.amount,
          securityToken: session.securityToken,
        })
      );
    const lookup = () => run(adapter.lookup(reference));
    const capability = {
      paymentId: session.providerOrderId,
      token: session.securityToken,
    };
    const read = () =>
      run(
        database.db
          .select()
          .from(mockPaymentSessions)
          .where(eq(mockPaymentSessions.paymentId, session.providerOrderId))
      );
    const request = (decision: string, token = session.securityToken) =>
      new Request(session.hostedPage, {
        method: "POST",
        body: new URLSearchParams({
          paymentId: session.providerOrderId,
          token,
          decision,
        }),
      });
    const submit = (decision: string, token?: string) =>
      run(
        submitMockHostedPaymentDecision(
          request(decision, token),
          database.layer
        )
      );

    return {
      adapter,
      session,
      reference,
      verify,
      lookup,
      capability,
      read,
      request,
      submit,
    };
  };

  const seedWebhookOrder = async () => {
    const created = await createSession();
    const reservation = await run(
      workspaceFixtures(database.db).reservation({
        stage: { reservation: "held", payment: "pending" },
      })
    );
    const attemptId = paymentAttemptIdSchema.make(crypto.randomUUID());
    await run(
      database.db.insert(paymentAttempts).values({
        id: attemptId,
        orderId: orderIdSchema.make(reservation.id),
        workspaceReservationId: reservation.id,
        provider: "mock",
        providerOrderId: created.session.providerOrderId,
        securityToken: created.session.securityToken,
        state: "pending",
        amountValue: input.amount.value,
        amountExponent: input.amount.exponent,
        currency: input.amount.currency,
      })
    );
    await run(
      database.db
        .update(workspaceReservations)
        .set({ activePaymentAttemptId: attemptId })
        .where(eq(workspaceReservations.id, reservation.id))
    );
    await run(
      database.db
        .update(mockPaymentSessions)
        .set({ outcome: "approved", decidedAt: sql`now()` })
        .where(
          eq(mockPaymentSessions.paymentId, created.session.providerOrderId)
        )
    );
    return {
      ...created,
      reservationId: reservation.id,
      attemptId,
    };
  };

  const runWebhookRpc = async (
    notification: {
      readonly eventId: string;
      readonly paymentId: string;
      readonly token: string;
    },
    settings: Settings,
    providers?: Layer.Layer<PreviewExternalProviders>
  ) => {
    const publications: QueuePublication[] = [];
    const exit = await Effect.runPromiseExit(
      processMockPaymentWebhookRpc({ notification }).pipe(
        Effect.provide(StandaloneHostFeatureFlagSources),
        Effect.provide(
          Layer.mergeAll(
            database.layer,
            WorkspaceDatabaseAdvisoryLock.makeLayer(database.databasePool),
            collectQueuePublications(publications),
            configured({
              WORKSPACE_PUBLIC_ORIGIN: "https://workspace-preview.example.test",
              RESERVATION_ACCESS_TOKEN_SECRET:
                "synthetic-preview-reservation-access-secret",
              ACCOUNTING_DOCUMENT_SNAPSHOT_KEY_MOCK_GATE:
                "synthetic accounting key for mock payment gate",
              ...settings,
            }),
            providers ?? Layer.empty
          )
        )
      )
    );
    const failures = Exit.isFailure(exit)
      ? exit.cause.reasons.flatMap((reason) =>
          reason._tag === "Fail" ? [reason.error] : []
        )
      : [];
    return { exit, publications, failures };
  };

  const expectUnsettled = async (
    settled: Awaited<ReturnType<typeof seedWebhookOrder>>,
    eventId: string
  ) => {
    const storedEvents = await run(
      database.db
        .select()
        .from(webhookEvents)
        .where(eq(webhookEvents.eventId, eventId))
    );
    expect(storedEvents).toEqual([]);
    const [storedAttempt] = await run(
      database.db
        .select({ state: paymentAttempts.state })
        .from(paymentAttempts)
        .where(eq(paymentAttempts.id, settled.attemptId))
    );
    expect(storedAttempt).toEqual({ state: "pending" });
    const [storedReservation] = await run(
      database.db
        .select({ paymentState: workspaceReservations.paymentState })
        .from(workspaceReservations)
        .where(eq(workspaceReservations.id, settled.reservationId))
    );
    expect(storedReservation).toEqual({ paymentState: "pending" });
  };

  test("authorizes a hosted page and persists its decision through the RPC handlers", async () => {
    setDeploymentConfig({ WORKSPACE_PAYMENT_PROVIDER: "mock" });
    useRpc = true;
    const { session, request, read } = await createSession();
    expect((await GET(new Request(session.hostedPage))).status).toBe(200);
    const response = await POST(request("approved"));
    expect(response.status).toBe(303);
    expect(response.headers.get("location")).toBe(input.resultUrl);
    expect(await read()).toMatchObject([{ outcome: "approved" }]);
  });

  test("refused installed preview settings block hosted RPCs and webhook mutations on Postgres even for valid stored capabilities", async () => {
    setDeploymentConfig({ WORKSPACE_PAYMENT_PROVIDER: "mock" });
    const pending = await createSession();
    const settled = await seedWebhookOrder();

    useRpc = true;
    for (const [
      index,
      { settings, providers },
    ] of refusedCheckoutProviders().entries()) {
      rpcBackendConfig = withNexiCredentials(settings);
      rpcBackendProviders = providers;

      const getResponse = await GET(new Request(pending.session.hostedPage));
      expect(getResponse.status).toBe(404);
      expect(await getResponse.text()).toBe("");
      expect(getResponse.headers.get("Cache-Control")).toBe(
        "private, no-store"
      );

      const postResponse = await POST(pending.request("approved"));
      expect(postResponse.status).toBe(404);
      expect(await postResponse.text()).toBe("");
      expect(await pending.read()).toMatchObject([
        { outcome: "pending", decidedAt: null },
      ]);

      const eventId = `refused-preview-event-${index}-${crypto.randomUUID()}`;
      const { exit, publications, failures } = await runWebhookRpc(
        {
          eventId,
          paymentId: settled.session.providerOrderId,
          token: settled.session.securityToken,
        },
        withNexiCredentials(settings),
        providers
      );
      expect(Exit.isFailure(exit)).toBe(true);
      expect(failures).toHaveLength(1);
      expect(failures[0]).toBeInstanceOf(MockPaymentWebhookRefused);
      expect(failures[0]).toMatchObject({
        _tag: "MockPaymentWebhookRefused",
        failure: "inactive_provider",
        analytics: [],
      });
      expect(publications).toEqual([]);

      await expectUnsettled(settled, eventId);
    }
  });

  test("explicit verified installed mock preview and ordinary sandbox settle hosted RPCs and webhooks on Postgres", async () => {
    setDeploymentConfig({ WORKSPACE_PAYMENT_PROVIDER: "mock" });
    const runtime = runtimeFor(1878, "api");
    const installed = {
      binding: bindingFor(runtime),
      role: "api",
      checkoutPayment: "mock",
    } as const;
    const installedProviders = previewExternalProviders({
      ...installed,
      dotypos: makePreviewHarness("webhook").dotypos,
    });
    const installedSettings = runtimeSettingsFor(runtime);

    for (const host of [
      { settings: installedSettings, providers: installedProviders },
      {
        settings: { WORKSPACE_DEPLOYMENT_STAGE: "sandbox" } satisfies Settings,
        providers: undefined,
      },
    ]) {
      const pending = await createSession();
      useRpc = true;
      rpcBackendConfig = host.settings;
      rpcBackendProviders = host.providers;

      expect((await GET(new Request(pending.session.hostedPage))).status).toBe(
        200
      );
      const postResponse = await POST(pending.request("approved"));
      expect(postResponse.status).toBe(303);
      expect(postResponse.headers.get("location")).toBe(input.resultUrl);
      const [decided] = await pending.read();
      expect(decided).toMatchObject({ outcome: "approved" });
      expect(decided?.decidedAt).not.toBeNull();

      const order = await seedWebhookOrder();
      const mismatch = await runWebhookRpc(
        {
          eventId: `mismatch-${crypto.randomUUID()}`,
          paymentId: order.session.providerOrderId,
          token: "0".repeat(64),
        },
        host.settings,
        host.providers
      );
      expect(mismatch.failures).toMatchObject([
        {
          _tag: "MockPaymentWebhookRefused",
          failure: "verification_mismatch",
          analytics: [],
        },
      ]);
      expect(mismatch.publications).toEqual([]);

      const eventId = `accepted-${crypto.randomUUID()}`;
      const notification = {
        eventId,
        paymentId: order.session.providerOrderId,
        token: order.session.securityToken,
      };
      if (host.providers) {
        const incomplete = await runWebhookRpc(
          notification,
          host.settings,
          previewExternalProviders(installed)
        );
        expect(incomplete.failures).toMatchObject([
          {
            _tag: "MockPaymentWebhookRefused",
            failure: "transition_failed",
            analytics: [],
          },
        ]);
        expect(incomplete.publications).toEqual([]);
        await expectUnsettled(order, eventId);
      }
      const accepted = await runWebhookRpc(
        notification,
        host.settings,
        host.providers
      );
      expect(Exit.isSuccess(accepted.exit)).toBe(true);
      if (Exit.isSuccess(accepted.exit)) {
        expect(accepted.exit.value.result).toEqual({
          result: {
            status: "accepted",
            eventId,
            orderId: order.session.providerOrderId,
          },
          analytics: [],
        });
      }
      expect(accepted.publications.map((item) => item.topic)).toContain(
        "workspace-paid-fulfillment"
      );

      const [storedAttempt] = await run(
        database.db
          .select({ state: paymentAttempts.state })
          .from(paymentAttempts)
          .where(eq(paymentAttempts.id, order.attemptId))
      );
      expect(storedAttempt).toEqual({ state: "paid" });
      const [storedReservation] = await run(
        database.db
          .select({ paymentState: workspaceReservations.paymentState })
          .from(workspaceReservations)
          .where(eq(workspaceReservations.id, order.reservationId))
      );
      expect(storedReservation).toEqual({ paymentState: "paid" });
      const [storedEvent] = await run(
        database.db
          .select({ state: webhookEvents.state })
          .from(webhookEvents)
          .where(eq(webhookEvents.eventId, eventId))
      );
      expect(storedEvent).toEqual({ state: "processed" });
    }
  });

  test("administration records a refund from the installed preview's own mock session without consulting Nexi", async () => {
    const runtime = runtimeFor(1878, "api");
    const settings = withNexiCredentials(runtimeSettingsFor(runtime));
    const providers = previewExternalProviders({
      role: "api",
      binding: bindingFor(runtime),
      checkoutPayment: "mock",
      dotypos: makePreviewHarness("refund").dotypos,
    });
    const order = await seedWebhookOrder();
    const paymentId = order.session.providerOrderId;
    const paid = await runWebhookRpc(
      {
        eventId: `paid-${crypto.randomUUID()}`,
        paymentId,
        token: order.session.securityToken,
      },
      settings,
      providers
    );
    expect(Exit.isSuccess(paid.exit)).toBe(true);
    await run(
      database.db
        .update(paymentAttempts)
        .set({ refundState: "required", refundTargetValue: input.amount.value })
        .where(eq(paymentAttempts.id, order.attemptId))
    );

    const reconcile = () =>
      Effect.runPromise(
        Effect.flatMap(PaymentRefundService, (refunds) =>
          refunds.reconcileReservationRefunds(order.reservationId)
        ).pipe(
          Effect.provide(
            HostedPaymentRefunds.pipe(
              Layer.provide(
                Layer.mergeAll(database.layer, configured(settings), providers)
              )
            )
          )
        )
      );
    expect(await reconcile()).toMatchObject([
      { state: "paid", refundState: "required", refundedAmountValue: null },
    ]);
    await run(
      database.db
        .update(mockPaymentSessions)
        .set({
          refundedAt: sql`now()`,
          refundedAmountMinor: input.amount.value,
        })
        .where(eq(mockPaymentSessions.paymentId, paymentId))
    );
    const refunded = await reconcile();
    expect(refunded).toMatchObject([
      {
        state: "paid",
        refundState: "refunded",
        refundedAmountValue: input.amount.value,
      },
    ]);
    expect(await reconcile()).toEqual(refunded);
    const [stored] = await run(
      database.db
        .select({
          refundState: paymentAttempts.refundState,
          amount: paymentAttempts.refundedAmountValue,
          refundedAt: paymentAttempts.refundedAt,
        })
        .from(paymentAttempts)
        .where(eq(paymentAttempts.id, order.attemptId))
    );
    expect(stored).toMatchObject({
      refundState: "refunded",
      amount: input.amount.value,
    });
    expect(stored?.refundedAt).toBeInstanceOf(Temporal.Instant);
  });

  test("only authorizes a synthetic E2E checkout inside protected preview", async () => {
    const { adapter, session, request, capability, verify } =
      await createSession();
    await expect(
      run(
        adapter.prepareSession({
          ...input,
          customer: {
            name: "Synthetic Customer",
            email: testEmailAddress("unrecognized"),
          },
        })
      )
    ).rejects.toThrow("Test payments require a synthetic account in preview.");

    setDeploymentConfig({ VERCEL_AUTOMATION_BYPASS_SECRET: undefined });
    expect((await GET(new Request(session.hostedPage))).status).toBe(404);
    expect((await POST(request("approved"))).status).toBe(404);
    expect(await run(authorizeMockPaymentSession(capability))).toBe(false);
    await expect(run(adapter.prepareSession(input))).rejects.toThrow(
      "Test payments require a synthetic account in preview."
    );

    setDeploymentConfig({
      VERCEL_ENV: "production",
      VERCEL_AUTOMATION_BYPASS_SECRET: "synthetic-test-protection",
    });
    expect((await GET(new Request(session.hostedPage))).status).toBe(404);
    expect((await POST(request("approved"))).status).toBe(404);

    setDeploymentConfig({ VERCEL_ENV: "preview" });
    expect(await verify()).toMatchObject({
      status: "pending",
      providerStatus: "pending",
    });
  });

  test("leaves the payment pending until a valid decision and persists only the authority hash", async () => {
    const {
      adapter,
      session,
      reference,
      capability,
      verify,
      lookup,
      read,
      submit,
    } = await createSession();
    const [stored] = await read();
    expect(
      stored?.capabilityHash ===
        createHash("sha256").update(session.securityToken).digest("hex")
    ).toBe(true);
    expect(stored).toMatchObject({ outcome: "pending", decidedAt: null });

    const wrongToken = "0".repeat(64);
    const untrustedUrl = new URL(session.hostedPage);
    untrustedUrl.searchParams.set("token", wrongToken);
    expect(
      (
        await run(
          readMockHostedPaymentPage(new Request(untrustedUrl), database.layer)
        )
      ).status
    ).toBe(404);
    expect((await submit("approved", wrongToken)).status).toBe(404);
    expect((await submit("invalid")).status).toBe(404);
    expect(
      await run(
        authorizeMockPaymentSession({ ...capability, token: wrongToken })
      )
    ).toBe(false);
    expect(await lookup()).toMatchObject({
      hasActivity: false,
      canRetry: false,
    });
    expect(await verify()).toMatchObject({ status: "pending", mismatches: [] });

    const page = await run(
      readMockHostedPaymentPage(new Request(session.hostedPage), database.layer)
    );
    expect(page.status).toBe(200);
    expect(page.headers.get("Cache-Control")).toBe("private, no-store");
    expect(page.headers.get("Referrer-Policy")).toBe("no-referrer");
    const html = await page.text();
    expect(html.includes("Approve test payment")).toBe(true);
    expect(html.includes("Decline test payment")).toBe(true);

    const response = await submit("approved");
    expect(response.status).toBe(303);
    expect(response.headers.get("Location")).toBe(input.resultUrl);
    expect(await verify()).toMatchObject({
      status: "success",
      providerStatus: "succeeded",
    });
    expect(
      await run(
        adapter.verify({
          ...reference,
          amount: input.amount,
          securityToken: wrongToken,
        })
      )
    ).toMatchObject({ status: "failure", mismatches: ["securityToken"] });
    expect((await submit("declined")).status).toBe(303);
    expect(await verify()).toMatchObject({ status: "success" });
  });

  test("records one concurrent decision and keeps declines retryable", async () => {
    const racy = await createSession();
    const responses = await Promise.all([
      racy.submit("declined"),
      racy.submit("approved"),
    ]);
    expect(responses.map((response) => response.status)).toEqual([303, 303]);
    const [winner] = await racy.read();
    if (!winner) throw new Error("Missing winning payment decision");
    expect(["approved", "declined"]).toContain(winner.outcome);
    expect(winner.decidedAt).not.toBeNull();
    await racy.submit(winner.outcome === "declined" ? "approved" : "declined");
    expect(await racy.read()).toEqual([winner]);

    const declined = await createSession();
    expect((await declined.submit("declined")).status).toBe(303);
    expect(await declined.verify()).toMatchObject({
      status: "failure",
      terminalState: "failed",
      providerStatus: "declined",
      failureCode: "mock_payment_failed",
    });
    expect(await declined.lookup()).toMatchObject({
      hasActivity: true,
      canRetry: true,
    });
  });

  test("reports provider-side cancellations and refunds on repeated reads", async () => {
    const cancelled = await createSession();
    await run(
      database.db
        .update(mockPaymentSessions)
        .set({ cancelledAt: sql`now()` })
        .where(
          eq(mockPaymentSessions.paymentId, cancelled.session.providerOrderId)
        )
    );
    expect((await cancelled.submit("approved")).status).toBe(303);
    expect(await cancelled.verify()).toMatchObject({
      status: "failure",
      terminalState: "cancelled",
      providerStatus: "canceled",
    });
    expect(await cancelled.lookup()).toMatchObject({ canRetry: true });

    const refunded = await createSession();
    await refunded.submit("approved");
    await run(
      database.db
        .update(mockPaymentSessions)
        .set({
          refundedAt: sql`now()`,
          refundedAmountMinor: input.amount.value,
        })
        .where(
          eq(mockPaymentSessions.paymentId, refunded.session.providerOrderId)
        )
    );
    const lookup = await refunded.lookup();
    expect(lookup).toMatchObject({
      canRetry: false,
      refund: {
        amount: input.amount.value,
        lastRefundedAt: expect.any(String),
      },
    });
    expect(lookup.refund?.operationIds).toHaveLength(1);
    expect(await refunded.lookup()).toEqual(lookup);
  });
});
