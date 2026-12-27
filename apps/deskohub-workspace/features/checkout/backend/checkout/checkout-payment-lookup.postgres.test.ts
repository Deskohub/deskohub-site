import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, describe, expect, test } from "bun:test";
import {
  type NexiCorrelationId,
  NexiCorrelationIdSchema,
} from "@deskohub/nexi";
import { unusedWorkspaceDatabase } from "@deskohub/workspace-backend/db/recording-database.test-utils";
import { PaymentRetryProviderCheck } from "@deskohub/workspace-backend/features/checkout/backend/checkout/payment-retry-provider-check";
import { mockHostedPaymentPath } from "@deskohub/workspace-backend/features/checkout/backend/payment/mock-payment-provider";
import type { PaymentProvider } from "@deskohub/workspace-backend/features/checkout/backend/payment/payment-provider";
import {
  checkoutHostResponse,
  forbidCheckoutNetwork,
  withNexiCredentials,
} from "@deskohub/workspace-backend/features/checkout/checkout-payment-host.test-utils";
import { checkoutProviderLookup } from "@deskohub/workspace-backend/features/checkout/checkout-payment-lookup";
import { paymentRetryProviderCheck } from "@deskohub/workspace-backend/features/checkout/prepare-payment-retry-rpc";
import {
  type PreviewExternalProviders,
  previewExternalProviders,
} from "@deskohub/workspace-backend/shared/preview-external-providers";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import {
  type PaymentAttemptId,
  paymentAttemptIdSchema,
} from "@deskohub/workspace-domain/features/checkout/checkout-identifiers";
import { NEXI_HPP_REQUEST_NOT_SENT_STATUS } from "@deskohub/workspace-domain/features/checkout/payment-fallback";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { eq } from "drizzle-orm";
import { Effect, Layer, Result } from "effect";
import type { WorkspaceDatabase } from "@/db/database.service";
import {
  mockPaymentSessions,
  type PaymentAttemptUnpaidOutcome,
  paymentAttempts,
  workspaceReservations,
} from "@/db/schema";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { CheckoutPaymentPageService } from "./checkout-payment-page.service";
import { PaymentPageProviderStatus } from "./payment-page-provider-status";

const primaryDatabase = await createWorkspacePostgresSuiteDatabase(
  "payment_lookup_primary"
);
let secondaryDatabase: WorkspacePostgresSuiteDatabase | null = null;
if (primaryDatabase) {
  try {
    secondaryDatabase = await createWorkspacePostgresSuiteDatabase(
      "payment_lookup_secondary"
    );
  } catch (error) {
    await primaryDatabase.close();
    throw error;
  }
}

afterAll(async () => {
  const results = await Promise.allSettled([
    primaryDatabase?.close(),
    secondaryDatabase?.close(),
  ]);
  for (const result of results) {
    if (result.status === "rejected") throw result.reason;
  }
});

type MockSessionInput = {
  readonly paymentId: string;
  readonly outcome: "pending" | "approved" | "declined";
  readonly createdAt?: Temporal.Instant;
  readonly decidedAt?: Temporal.Instant | null;
  readonly cancelledAt?: Temporal.Instant | null;
};

const syntheticMockRedirectUrl = (paymentId: string) =>
  `https://deskohub-synthetic-1878.vercel.app${mockHostedPaymentPath}?paymentId=${paymentId}&token=${"b".repeat(64)}`;

const syntheticMockPaymentId = () => `mock-${crypto.randomUUID()}`;

const insertMockSession = (
  database: WorkspacePostgresSuiteDatabase,
  input: MockSessionInput
) =>
  Effect.runPromise(
    database.db
      .insert(mockPaymentSessions)
      .values({
        paymentId: input.paymentId,
        capabilityHash: "a".repeat(64),
        amountMinor: 30_000,
        currency: "CZK",
        returnUrl: `https://deskohub-synthetic-1878.vercel.app/en-US/checkout/pay/return/${input.paymentId}`,
        outcome: input.outcome,
        createdAt:
          input.createdAt ?? Temporal.Now.instant().subtract({ minutes: 10 }),
        decidedAt: input.decidedAt ?? null,
        cancelledAt: input.cancelledAt ?? null,
      })
      .pipe(Effect.asVoid)
  );

const seedReopenOrder = async (
  database: WorkspacePostgresSuiteDatabase,
  input: {
    readonly orderId?: WorkspaceReservationId;
    readonly attemptId?: PaymentAttemptId;
    readonly correlationId?: NexiCorrelationId;
    readonly provider: PaymentProvider;
    readonly providerOrderId: string;
    readonly attemptCreatedAt: Temporal.Instant;
    readonly providerRedirectUrl: string;
    readonly mockSession?: Omit<MockSessionInput, "paymentId">;
  }
) => {
  const reservation = await Effect.runPromise(
    workspaceFixtures(database.db).reservation({
      stage: { reservation: "held", payment: "pending" },
      at: input.attemptCreatedAt,
      overrides: {
        ...(input.orderId && { id: input.orderId }),
        ...(input.correlationId && { correlationId: input.correlationId }),
        reservationHoldExpiresAt: input.attemptCreatedAt.add({ minutes: 15 }),
        reservationCreatedAt: input.attemptCreatedAt,
        createdAt: input.attemptCreatedAt,
        updatedAt: input.attemptCreatedAt,
      },
    })
  );
  const [attempt] = await Effect.runPromise(
    database.db
      .insert(paymentAttempts)
      .values({
        ...(input.attemptId && { id: input.attemptId }),
        workspaceReservationId: reservation.id,
        orderId: orderIdSchema.make(reservation.id),
        provider: input.provider,
        providerOrderId: input.providerOrderId,
        securityToken: "synthetic-security-token",
        state: "pending",
        amountValue: 30_000,
        amountExponent: 2,
        currency: "CZK",
        providerRedirectUrl: input.providerRedirectUrl,
        lastProviderStatus: "pending",
        providerOrderCreatedAt: input.attemptCreatedAt,
        createdAt: input.attemptCreatedAt,
        updatedAt: input.attemptCreatedAt,
      })
      .returning()
  );
  if (!attempt) {
    throw new Error("Expected seeded payment attempt row.");
  }
  await Effect.runPromise(
    database.db
      .update(workspaceReservations)
      .set({ activePaymentAttemptId: attempt.id })
      .where(eq(workspaceReservations.id, reservation.id))
      .pipe(Effect.asVoid)
  );
  if (input.mockSession) {
    await insertMockSession(database, {
      paymentId: input.providerOrderId,
      ...input.mockSession,
    });
  }
  return { reservation, attempt };
};

const providerStatusFromLookup = (mockPayments: boolean) =>
  Layer.unwrap(
    Effect.map(checkoutProviderLookup(mockPayments), ({ lookup, timeout }) =>
      PaymentPageProviderStatus.withProviderLookup(
        timeout,
        Effect.succeed(lookup)
      )
    )
  );

describe.skipIf(!primaryDatabase || !secondaryDatabase)(
  "installed preview payment lookup and retry on Postgres",
  () => {
    if (!primaryDatabase || !secondaryDatabase) return;

    forbidCheckoutNetwork();

    const runtime = runtimeFor(1878, "api");
    const installedPreviewEnv = Layer.mergeAll(
      previewExternalProviders({
        binding: bindingFor(runtime),
        role: "api",
        checkoutPayment: "mock",
      }),
      primaryDatabase.layer,
      configured(withNexiCredentials(runtimeSettingsFor(runtime)))
    );

    const reopenOrder = (
      orderId: WorkspaceReservationId,
      mockPayments = false
    ) => {
      const pageLayer = CheckoutPaymentPageService.withAuthorization(
        Effect.succeed(() => Effect.succeed(true))
      ).pipe(
        Layer.provide(
          Layer.mergeAll(
            CheckoutPaymentPageService.repositories,
            providerStatusFromLookup(mockPayments)
          )
        ),
        Layer.provide(installedPreviewEnv)
      );
      return Effect.flatMap(CheckoutPaymentPageService, (service) =>
        service.reopen({ orderId, locale: "en-US" })
      ).pipe(Effect.provide(pageLayer), Effect.runPromise);
    };

    const observeAttempt = (
      attempt: {
        readonly provider: PaymentProvider;
        readonly providerOrderId: string;
      },
      correlationId: NexiCorrelationId
    ) =>
      Effect.flatMap(PaymentPageProviderStatus, (status) =>
        status.observe({ attempt, reservation: { correlationId } })
      ).pipe(
        Effect.provide(
          providerStatusFromLookup(false).pipe(
            Layer.provide(installedPreviewEnv)
          )
        ),
        Effect.runPromise
      );

    test("reopens still-pending simulated payments past six minutes and refuses ended, missing, or Nexi attempts", async () => {
      const now = Temporal.Now.instant();
      const tenMinutesAgo = now.subtract({ minutes: 10 });
      const oneMinuteAgo = now.subtract({ minutes: 1 });

      // Still-pending simulated session past the 6-minute provisional window
      // reopens because PostgreSQL reports no_activity.
      const pendingPaymentId = syntheticMockPaymentId();
      const pendingRedirectUrl = syntheticMockRedirectUrl(pendingPaymentId);
      const pendingOrder = await seedReopenOrder(primaryDatabase, {
        provider: "mock",
        providerOrderId: pendingPaymentId,
        attemptCreatedAt: tenMinutesAgo,
        providerRedirectUrl: pendingRedirectUrl,
        mockSession: { outcome: "pending", createdAt: tenMinutesAgo },
      });
      expect(await reopenOrder(pendingOrder.reservation.id)).toEqual({
        state: "opened",
        providerRedirectUrl: pendingRedirectUrl,
      });

      // Approved, declined, and cancelled mock sessions report activity and
      // refuse reopening even inside the 6-minute provisional window.
      for (const session of [
        { outcome: "approved" as const, decidedAt: oneMinuteAgo },
        { outcome: "declined" as const, decidedAt: oneMinuteAgo },
        { outcome: "pending" as const, cancelledAt: oneMinuteAgo },
      ]) {
        const paymentId = syntheticMockPaymentId();
        const endedOrder = await seedReopenOrder(primaryDatabase, {
          provider: "mock",
          providerOrderId: paymentId,
          attemptCreatedAt: oneMinuteAgo,
          providerRedirectUrl: syntheticMockRedirectUrl(paymentId),
          mockSession: { ...session, createdAt: tenMinutesAgo },
        });
        expect(await reopenOrder(endedOrder.reservation.id)).toEqual({
          state: "closed",
          reason: "window_elapsed",
        });
      }

      // A missing simulated session observes as unknown and refuses reopening
      // past the 6-minute provisional window.
      const missingPaymentId = syntheticMockPaymentId();
      const missingOrder = await seedReopenOrder(primaryDatabase, {
        provider: "mock",
        providerOrderId: missingPaymentId,
        attemptCreatedAt: tenMinutesAgo,
        providerRedirectUrl: syntheticMockRedirectUrl(missingPaymentId),
      });
      expect(
        await observeAttempt(
          { provider: "mock", providerOrderId: missingPaymentId },
          missingOrder.reservation.correlationId
        )
      ).toBe("unknown");
      expect(await reopenOrder(missingOrder.reservation.id)).toEqual({
        state: "closed",
        reason: "window_elapsed",
      });

      // A stored Nexi attempt stays inactive even before six minutes and even
      // with ambient synthetic Nexi credentials.
      const nexiOrderId = `nexi-order-${crypto.randomUUID()}`;
      const nexiOrder = await seedReopenOrder(primaryDatabase, {
        provider: "nexi",
        providerOrderId: nexiOrderId,
        attemptCreatedAt: oneMinuteAgo,
        providerRedirectUrl: "https://nexi.invalid/hosted/order-1878",
      });
      expect(
        await observeAttempt(
          { provider: "nexi", providerOrderId: nexiOrderId },
          nexiOrder.reservation.correlationId
        )
      ).toBe("inactive");
      expect(await reopenOrder(nexiOrder.reservation.id)).toEqual({
        state: "closed",
        reason: "window_elapsed",
      });

      const direct = await checkoutProviderLookup(false).pipe(
        Effect.provide(installedPreviewEnv),
        Effect.runPromise
      );
      expect(direct.lookup("mock")).toBeDefined();
      expect(direct.lookup("nexi")).toBeUndefined();
    });

    test("retry verdicts follow stored mock sessions and refuse missing or inactive Nexi fallback attempts", async () => {
      const now = Temporal.Now.instant();
      const correlationId = NexiCorrelationIdSchema.make(
        `corr-retry-${crypto.randomUUID()}`
      );
      const declinedId = syntheticMockPaymentId();
      const cancelledId = syntheticMockPaymentId();
      const pendingId = syntheticMockPaymentId();
      const approvedId = syntheticMockPaymentId();
      const missingId = syntheticMockPaymentId();

      await Promise.all([
        insertMockSession(primaryDatabase, {
          paymentId: declinedId,
          outcome: "declined",
          decidedAt: now,
        }),
        insertMockSession(primaryDatabase, {
          paymentId: cancelledId,
          outcome: "pending",
          cancelledAt: now,
        }),
        insertMockSession(primaryDatabase, {
          paymentId: pendingId,
          outcome: "pending",
        }),
        insertMockSession(primaryDatabase, {
          paymentId: approvedId,
          outcome: "approved",
          decidedAt: now,
        }),
      ]);

      const checkRetry = (
        attempt: {
          readonly provider: PaymentProvider;
          readonly providerOrderId: string;
          readonly unpaidOutcome?: PaymentAttemptUnpaidOutcome | null;
          readonly lastProviderStatus?: string | null;
          readonly securityToken?: string | null;
          readonly providerRedirectUrl?: string | null;
        },
        options: {
          readonly mockPayments?: boolean;
          readonly connectionFallback?: boolean;
        } = {}
      ) =>
        Effect.flatMap(PaymentRetryProviderCheck, (service) =>
          service.check({
            attempt: {
              provider: attempt.provider,
              providerOrderId: attempt.providerOrderId,
              unpaidOutcome: attempt.unpaidOutcome ?? null,
              lastProviderStatus: attempt.lastProviderStatus ?? null,
              securityToken: attempt.securityToken ?? null,
              providerRedirectUrl: attempt.providerRedirectUrl ?? null,
              amount: { value: 30_000, exponent: 2, currency: "CZK" },
            },
            reservation: { correlationId },
          })
        ).pipe(
          Effect.provide(
            paymentRetryProviderCheck(
              options.mockPayments ?? false,
              options.connectionFallback
            ).pipe(Layer.provide(installedPreviewEnv))
          ),
          Effect.result,
          Effect.runPromise
        );

      expect(
        await checkRetry({ provider: "mock", providerOrderId: declinedId })
      ).toEqual(Result.succeed("ended_unpaid"));
      expect(
        await checkRetry({ provider: "mock", providerOrderId: cancelledId })
      ).toEqual(Result.succeed("ended_unpaid"));
      expect(
        await checkRetry({ provider: "mock", providerOrderId: pendingId })
      ).toEqual(Result.succeed("may_settle"));
      expect(
        await checkRetry({ provider: "mock", providerOrderId: approvedId })
      ).toEqual(Result.succeed("may_settle"));

      expect(
        await checkRetry({ provider: "mock", providerOrderId: missingId })
      ).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "PaymentRetryUnavailableError",
          message: "The payment provider could not be asked.",
        },
      });

      // An inactive Nexi attempt marked for connection fallback stays refused
      // on an installed preview even when mockPayments and connectionFallback
      // are enabled.
      const fallbackNexiAttempt = {
        provider: "nexi" as const,
        providerOrderId: `nexi-fallback-${crypto.randomUUID()}`,
        unpaidOutcome: "fallback_eligible" as const,
        lastProviderStatus: NEXI_HPP_REQUEST_NOT_SENT_STATUS,
        securityToken: null,
        providerRedirectUrl: null,
      };
      for (const options of [
        { mockPayments: false, connectionFallback: false },
        { mockPayments: true, connectionFallback: true },
      ]) {
        expect(await checkRetry(fallbackNexiAttempt, options)).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "PaymentRetryUnavailableError",
            message: "The original payment provider is inactive.",
          },
        });
      }
    });

    test("concurrent hosts isolate installed preview lookups across two databases with the same IDs", async () => {
      const apiA = runtimeFor(1878, "api");
      const apiB = runtimeFor(18780, "api");
      const worker = runtimeFor(1878, "tasks-worker");
      const now = Temporal.Now.instant();
      const tenMinutesAgo = now.subtract({ minutes: 10 });

      const sharedOrderId = workspaceReservationIdSchema.make(
        "01a24fb1-f37f-75c0-a1e4-8189ed2a94ca"
      );
      const sharedAttemptId = paymentAttemptIdSchema.make(
        "0c6f7c38-55bb-4a6e-9d2e-0b8f3b5e7a11"
      );
      const sharedCorrelationId = NexiCorrelationIdSchema.make(
        "corr-preview-isolation-shared"
      );
      const sharedPaymentId = "mock-aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
      const sharedRedirectUrl = syntheticMockRedirectUrl(sharedPaymentId);

      await Promise.all([
        seedReopenOrder(primaryDatabase, {
          orderId: sharedOrderId,
          attemptId: sharedAttemptId,
          correlationId: sharedCorrelationId,
          provider: "mock",
          providerOrderId: sharedPaymentId,
          attemptCreatedAt: tenMinutesAgo,
          providerRedirectUrl: sharedRedirectUrl,
          mockSession: { outcome: "pending", createdAt: tenMinutesAgo },
        }),
        seedReopenOrder(secondaryDatabase, {
          orderId: sharedOrderId,
          attemptId: sharedAttemptId,
          correlationId: sharedCorrelationId,
          provider: "mock",
          providerOrderId: sharedPaymentId,
          attemptCreatedAt: tenMinutesAgo,
          providerRedirectUrl: sharedRedirectUrl,
          mockSession: {
            outcome: "declined",
            createdAt: tenMinutesAgo,
            decidedAt: now,
          },
        }),
      ]);

      const runInHost = (
        settings: Settings,
        providers: Layer.Layer<PreviewExternalProviders> | undefined,
        database: Layer.Layer<WorkspaceDatabase>
      ) =>
        checkoutHostResponse(
          settings,
          providers,
          database,
          Effect.gen(function* () {
            const { lookup, timeout } = yield* checkoutProviderLookup(false);
            const mockLookup = lookup("mock");
            const nexiLookup = lookup("nexi");
            if (!mockLookup) {
              return {
                ok: true,
                hasMock: false,
                hasNexi: nexiLookup !== undefined,
              };
            }
            const [order, reopened] = yield* Effect.all([
              mockLookup({
                providerOrderId: sharedPaymentId,
                correlationId: sharedCorrelationId,
              }),
              Effect.flatMap(CheckoutPaymentPageService, (service) =>
                service.reopen({ orderId: sharedOrderId, locale: "en-US" })
              ).pipe(
                Effect.provide(
                  CheckoutPaymentPageService.withAuthorization(
                    Effect.succeed(() => Effect.succeed(true))
                  ).pipe(
                    Layer.provide(
                      Layer.mergeAll(
                        CheckoutPaymentPageService.repositories,
                        PaymentPageProviderStatus.withProviderLookup(
                          timeout,
                          Effect.succeed(lookup)
                        )
                      )
                    )
                  )
                ),
                Effect.orDie
              ),
            ]);
            return {
              ok: true,
              hasMock: true,
              hasNexi: nexiLookup !== undefined,
              hasActivity: order.hasActivity,
              canRetry: order.canRetry,
              reopened,
            };
          })
        );

      const inPreview = (
        target: ReturnType<typeof runtimeFor>,
        role: "api" | "tasks-worker",
        database?: Layer.Layer<WorkspaceDatabase>
      ) =>
        runInHost(
          withNexiCredentials(runtimeSettingsFor(target)),
          previewExternalProviders({
            binding: bindingFor(target),
            role,
            ...(database && { checkoutPayment: "mock" }),
          }),
          database ?? unusedWorkspaceDatabase
        );

      const responses = await Promise.all([
        inPreview(apiA, "api", primaryDatabase.layer),
        inPreview(apiB, "api", secondaryDatabase.layer),
        inPreview(apiB, "api"),
        inPreview(worker, "tasks-worker"),
        runInHost(
          { WORKSPACE_DEPLOYMENT_STAGE: "production" },
          undefined,
          unusedWorkspaceDatabase
        ),
      ]);

      const denied = {
        ok: false,
        message:
          'SourceError: Preview external provider "checkoutPayment" is disabled for this runtime.',
      };
      expect(responses).toEqual([
        {
          ok: true,
          hasMock: true,
          hasNexi: false,
          hasActivity: false,
          canRetry: false,
          reopened: {
            state: "opened",
            providerRedirectUrl: sharedRedirectUrl,
          },
        },
        {
          ok: true,
          hasMock: true,
          hasNexi: false,
          hasActivity: true,
          canRetry: true,
          reopened: {
            state: "closed",
            reason: "window_elapsed",
          },
        },
        denied,
        denied,
        { ok: true, hasMock: false, hasNexi: true },
      ]);
    });
  }
);
