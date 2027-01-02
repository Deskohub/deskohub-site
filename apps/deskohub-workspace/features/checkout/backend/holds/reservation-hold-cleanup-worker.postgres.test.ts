import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  expectTypeOf,
  spyOn,
  test,
} from "bun:test";
import { createHash } from "node:crypto";
import {
  DotyposBranchIdSchema,
  DotyposCloudIdSchema,
  type DotyposCustomerId,
  DotyposCustomerIdSchema,
  type DotyposReservationId,
  DotyposReservationIdSchema,
  type DotyposService,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { testEmailAddress } from "@deskohub/test-email";
import type { WorkspaceDatabase } from "@deskohub/workspace-backend/db/database.service";
import { ReservationHoldCleanupService } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup.service";
import { reservationHoldCleanupConsumer } from "@deskohub/workspace-backend/features/checkout/backend/holds/reservation-hold-cleanup-queue.service";
import {
  ProviderPaymentDeferral,
  type ProviderPaymentFinalizationResult,
  ProviderPaymentFinalizationService,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/provider-payment-finalization.service";
import type { ServerAnalytics } from "@deskohub/workspace-backend/shared/backend/analytics/server-analytics.service";
import { taskId } from "@deskohub/workspace-backend/shared/backend/queue/cloud-tasks-queue-publisher";
import { collectQueuePublications } from "@deskohub/workspace-backend/shared/backend/queue/collected-queue-publisher";
import { previewTaskPublication } from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publication";
import { decodeTask } from "@deskohub/workspace-backend/shared/backend/queue/preview-task-publisher.test-utils";
import type {
  QueuePublication,
  QueuePublisher,
} from "@deskohub/workspace-backend/shared/backend/queue/queue-publisher";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import { CacheTagExpiry } from "@deskohub/workspace-backend/shared/cache-tag-expiry";
import { ReservationWriteInvalidation } from "@deskohub/workspace-backend/shared/dotypos-reservation-write-invalidation";
import {
  PreviewExternalProviders,
  previewExternalProviders,
} from "@deskohub/workspace-backend/shared/preview-external-providers";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
  type Settings,
} from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { PreviewReservationHoldCleanup } from "@deskohub/workspace-backend/workers/reservation-hold-cleanup";
import { ReservationHoldCleanupOverServices } from "@deskohub/workspace-backend/workers/reservation-hold-cleanup.test-utils";
import { providerOrderAbandonmentTimeoutMinutes } from "@deskohub/workspace-domain/features/checkout/provider-order-abandonment";
import {
  type WorkspaceCacheTag,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { eq, inArray } from "drizzle-orm";
import { type Config, Context, Effect, Layer, Logger, Option } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  accountAnalyticsConsentDecisions,
  customerAccounts,
  mockPaymentSessions,
  paymentAttempts,
  workspaceReservations,
} from "@/db/schema";
import type { CustomerAccountId } from "@/features/account/customer-account";
import {
  type PaymentAttemptId,
  paymentAttemptIdSchema,
} from "@/features/checkout/checkout-identifiers";
import type { AnalyticsConsentDecision } from "@/features/legal/analytics-consent-decision";
import { getLegalDocumentVersion } from "@/features/legal/document-version";
import {
  type WorkspaceReservationId,
  workspaceReservationIdSchema,
} from "@/features/reservation/persistence-contracts";
import { standaloneReservationOrderId } from "@/features/reservation/reservation-order-id.test-utils";
import { recordServerAnalytics } from "@/shared/backend/analytics/server-analytics.service.mock";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import {
  type ReservationFixtureStage,
  workspaceFixtures,
} from "@/shared/testing/workspace-fixtures.test-utils";
import {
  createWorkspacePostgresSuiteDatabase,
  readReservationOrderMirror,
  type WorkspacePostgresSuiteDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { PreviewWorkerHoldCleanup } from "../../../../../deskohub-workspace-api/src/preview-application-consumers";

const alphaSuiteDatabase = await createWorkspacePostgresSuiteDatabase(
  "preview_holds_alpha"
);
let betaSuiteDatabase: WorkspacePostgresSuiteDatabase | null = null;
if (alphaSuiteDatabase) {
  try {
    betaSuiteDatabase =
      await createWorkspacePostgresSuiteDatabase("preview_holds_beta");
  } catch (error) {
    await alphaSuiteDatabase.close();
    throw error;
  }
}

afterAll(async () => {
  try {
    await alphaSuiteDatabase?.close();
  } finally {
    await betaSuiteDatabase?.close();
  }
});

const checkedAt = Temporal.Instant.from("2026-06-02T10:00:00Z");
const expiredHoldAt = checkedAt.subtract({ hours: 1 });
const reservedFrom = Temporal.Instant.from("2099-06-01T08:00:00Z");
const reservedUntil = Temporal.Instant.from("2099-06-01T16:00:00Z");
const reservationsTag = workspaceCacheTag(workspaceCacheTags.reservations);
const reservationRecordsTag = workspaceCacheTag(
  workspaceCacheTags.reservationRecords
);

type TrackedHostRows = {
  readonly database: WorkspacePostgresSuiteDatabase;
  readonly reservationIds: WorkspaceReservationId[];
  readonly mockPaymentIds: string[];
  readonly accounts: {
    readonly accountId: CustomerAccountId;
    readonly email: string;
  }[];
};

type ConsentHistoryEntry = {
  readonly decision: AnalyticsConsentDecision;
  readonly decidedAt: Temporal.Instant;
};

type SeedPendingMockOptions = {
  readonly attemptId?: PaymentAttemptId;
  readonly providerOrderId: string;
  readonly securityToken: string;
  readonly outcome: "pending" | "approved" | "declined";
  readonly providerOrderCreatedAt: Temporal.Instant;
  readonly decidedAt?: Temporal.Instant | null;
};

type SeedReservationOptions = {
  readonly label: string;
  readonly orderId: WorkspaceReservationId;
  readonly dotyposReservationId: DotyposReservationId;
  readonly stage: ReservationFixtureStage;
  readonly holdExpiresAt?: Temporal.Instant;
  readonly consentHistory?: readonly ConsentHistoryEntry[];
  readonly pendingMock?: SeedPendingMockOptions;
};

type SeededHostReservation = {
  readonly orderId: WorkspaceReservationId;
  readonly accountId: CustomerAccountId;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly dotyposReservationId: DotyposReservationId;
  readonly pendingAttemptId?: PaymentAttemptId | undefined;
};

type FinalizationCall = {
  readonly orderId: string;
  readonly paymentAttemptId?: string | undefined;
};

const runSilent = <A, E>(effect: Effect.Effect<A, E>) =>
  Effect.runPromise(effect.pipe(Effect.provide(Logger.layer([]))));

const runWithHost = <A, E, LayerE>(
  host: {
    readonly layer: Layer.Layer<ReservationHoldCleanupService, LayerE>;
  },
  effect: Effect.Effect<A, E, ReservationHoldCleanupService>
) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(Layer.merge(host.layer, Logger.layer([]))))
  );

const withSharedMemoMapHosts = <A, E, AlphaE, BetaE>(
  alphaHost: {
    readonly layer: Layer.Layer<ReservationHoldCleanupService, AlphaE>;
  },
  betaHost: {
    readonly layer: Layer.Layer<ReservationHoldCleanupService, BetaE>;
  },
  use: (hosts: {
    readonly alpha: typeof ReservationHoldCleanupService.Service;
    readonly beta: typeof ReservationHoldCleanupService.Service;
  }) => Effect.Effect<A, E>
) =>
  Effect.scoped(
    Effect.gen(function* () {
      const memoMap = yield* Layer.makeMemoMap;
      const scope = yield* Effect.scope;
      const alphaContext = yield* Layer.buildWithMemoMap(
        alphaHost.layer,
        memoMap,
        scope
      );
      const betaContext = yield* Layer.buildWithMemoMap(
        betaHost.layer,
        memoMap,
        scope
      );
      return yield* use({
        alpha: Context.get(alphaContext, ReservationHoldCleanupService),
        beta: Context.get(betaContext, ReservationHoldCleanupService),
      });
    })
  );

const cleanupTrackedRows = async (tracked: TrackedHostRows) => {
  const { db } = tracked.database;
  if (tracked.reservationIds.length > 0) {
    await db
      .update(workspaceReservations)
      .set({ activePaymentAttemptId: null })
      .where(inArray(workspaceReservations.id, tracked.reservationIds))
      .pipe(Effect.runPromise);
    await db
      .delete(workspaceReservations)
      .where(inArray(workspaceReservations.id, tracked.reservationIds))
      .pipe(Effect.runPromise);
    tracked.reservationIds.length = 0;
  }
  if (tracked.mockPaymentIds.length > 0) {
    await db
      .delete(mockPaymentSessions)
      .where(inArray(mockPaymentSessions.paymentId, tracked.mockPaymentIds))
      .pipe(Effect.runPromise);
    tracked.mockPaymentIds.length = 0;
  }
  if (tracked.accounts.length > 0) {
    const accountIds = tracked.accounts.map(({ accountId }) => accountId);
    await workspaceFixtures(db)
      .deleteAccounts(tracked.accounts)
      .pipe(Effect.runPromise);
    await db
      .delete(customerAccounts)
      .where(inArray(customerAccounts.id, accountIds))
      .pipe(Effect.runPromise);
    tracked.accounts.length = 0;
  }
};

const seedHostReservation = async (
  tracked: TrackedHostRows,
  options: SeedReservationOptions
): Promise<SeededHostReservation> => {
  const fixtures = workspaceFixtures(tracked.database.db);
  const account = await fixtures
    .account(`preview-holds-${options.label}`)
    .pipe(Effect.runPromise);
  tracked.accounts.push(account);

  const documentHash = getLegalDocumentVersion("en-US", "privacy-policy");
  for (const entry of options.consentHistory ?? []) {
    await tracked.database.db
      .insert(accountAnalyticsConsentDecisions)
      .values({
        accountId: account.accountId,
        decision: entry.decision,
        documentHash,
        locale: "en-US",
        decidedAt: entry.decidedAt,
        source: "banner",
      })
      .pipe(Effect.runPromise);
  }

  const dotyposCustomerId = DotyposCustomerIdSchema.make(
    `preview-customer-${options.label}`
  );
  const holdExpiresAt = options.holdExpiresAt ?? expiredHoldAt;
  const reservation = await fixtures
    .reservation({
      stage: options.stage,
      author: account.accountId,
      customer: dotyposCustomerId,
      at: holdExpiresAt,
      overrides: {
        id: options.orderId,
        dotyposReservationId: options.dotyposReservationId,
        reservationHoldExpiresAt: holdExpiresAt,
      },
    })
    .pipe(Effect.runPromise);
  tracked.reservationIds.push(reservation.id);

  let pendingAttemptId: PaymentAttemptId | undefined;
  if (options.stage.payment === "pending") {
    const mock = options.pendingMock;
    const attemptId =
      mock?.attemptId ??
      paymentAttemptIdSchema.make(
        `preview-attempt-${options.label}-${crypto.randomUUID()}`
      );
    if (mock) {
      await tracked.database.db
        .insert(paymentAttempts)
        .values({
          id: attemptId,
          workspaceReservationId: reservation.id,
          orderId: standaloneReservationOrderId(reservation.id),
          provider: "mock",
          providerOrderId: mock.providerOrderId,
          securityToken: mock.securityToken,
          state: "pending",
          amountValue: 29_000,
          amountExponent: 2,
          currency: "CZK",
          lastProviderStatus: "pending",
          providerOrderCreatedAt: mock.providerOrderCreatedAt,
          createdAt: mock.providerOrderCreatedAt,
          updatedAt: mock.providerOrderCreatedAt,
        })
        .pipe(Effect.runPromise);
      await tracked.database.db
        .insert(mockPaymentSessions)
        .values({
          paymentId: mock.providerOrderId,
          capabilityHash: createHash("sha256")
            .update(mock.securityToken)
            .digest("hex"),
          amountMinor: 29_000,
          currency: "CZK",
          returnUrl: `https://deskohub-synthetic-1878.vercel.app/en-US/checkout/pay/return/${reservation.id}`,
          outcome: mock.outcome,
          createdAt: mock.providerOrderCreatedAt,
          decidedAt:
            mock.outcome === "pending"
              ? null
              : (mock.decidedAt ??
                mock.providerOrderCreatedAt.add({ minutes: 1 })),
          cancelledAt: null,
        })
        .pipe(Effect.runPromise);
      tracked.mockPaymentIds.push(mock.providerOrderId);
    } else {
      await tracked.database.db
        .insert(paymentAttempts)
        .values({
          id: attemptId,
          workspaceReservationId: reservation.id,
          orderId: standaloneReservationOrderId(reservation.id),
          provider: "nexi",
          providerOrderId: NexiOrderIdSchema.make(
            `preview-nexi-${options.label}-${crypto.randomUUID()}`
          ),
          securityToken: "synthetic-nexi-security-token",
          state: "pending",
          amountValue: 29_000,
          amountExponent: 2,
          currency: "CZK",
          providerOrderCreatedAt: holdExpiresAt,
        })
        .pipe(Effect.runPromise);
    }
    await tracked.database.db
      .update(workspaceReservations)
      .set({ activePaymentAttemptId: attemptId })
      .where(eq(workspaceReservations.id, reservation.id))
      .pipe(Effect.runPromise);
    pendingAttemptId = attemptId;
  }

  return {
    orderId: reservation.id,
    accountId: account.accountId,
    dotyposCustomerId,
    dotyposReservationId: options.dotyposReservationId,
    pendingAttemptId,
  };
};

const createHostFixtures = (input: {
  readonly label: string;
  readonly database: WorkspacePostgresSuiteDatabase;
  readonly dotyposReservationId: DotyposReservationId;
  readonly dotyposCustomerId: DotyposCustomerId;
}) => {
  const branchId = DotyposBranchIdSchema.make(`branch-${input.label}`);
  const cloudId = DotyposCloudIdSchema.make(`cloud-${input.label}`);
  const tableId = DotyposTableIdSchema.make(`table-${input.label}`);
  const dotypos = makeInMemoryDotypos({
    customers: [
      {
        id: input.dotyposCustomerId,
        _cloudId: cloudId,
        firstName: "Synthetic",
        lastName: input.label,
        email: testEmailAddress(`preview-holds-${input.label}`),
        points: null,
        flags: "0",
        display: true,
        deleted: false,
      },
    ],
    reservations: [
      {
        id: input.dotyposReservationId,
        _branchId: branchId,
        _cloudId: cloudId,
        _customerId: input.dotyposCustomerId,
        _tableId: tableId,
        startDate: reservedFrom.toString(),
        endDate: reservedUntil.toString(),
        seats: "1",
        status: "NEW",
        note: `Deskohub Workspace (${input.label})`,
      },
    ],
    tables: [
      {
        id: tableId,
        _cloudId: cloudId,
        name: `Open Space ${input.label}`,
        seats: "8",
        display: true,
        enabled: true,
      },
    ],
  });

  const dotyposWithInvalidation = Layer.fresh(
    ReservationWriteInvalidation
  ).pipe(Layer.provide(dotypos.layer));

  const analytics = recordServerAnalytics();
  const invalidatedTags: WorkspaceCacheTag[][] = [];
  const cacheInvalidation = Layer.succeed(CacheInvalidation, {
    invalidate: (tags) =>
      Effect.sync(() => {
        invalidatedTags.push([...tags]);
      }),
  });

  const readReservation = async (id: WorkspaceReservationId) => {
    const [row] = await input.database.db
      .select()
      .from(workspaceReservations)
      .where(eq(workspaceReservations.id, id))
      .pipe(Effect.runPromise);
    return requireValue(row, `${input.label} reservation row`);
  };

  const readPaymentAttempt = async (id: PaymentAttemptId) => {
    const [row] = await input.database.db
      .select()
      .from(paymentAttempts)
      .where(eq(paymentAttempts.id, id))
      .pipe(Effect.runPromise);
    return requireValue(row, `${input.label} payment attempt row`);
  };

  const readDotyposStatus = async (id: DotyposReservationId) => {
    const result = await Effect.runPromise(dotypos.service.getReservation(id));
    return Option.map(result, ({ reservation }) => reservation.status).pipe(
      Option.getOrUndefined
    );
  };

  const readOrderMirror = (id: WorkspaceReservationId) =>
    readReservationOrderMirror(input.database.pool, id);

  return {
    dotyposWithInvalidation,
    analytics,
    invalidatedTags,
    cacheInvalidation,
    readReservation,
    readPaymentAttempt,
    readDotyposStatus,
    readOrderMirror,
  };
};

const createHoldCleanupHost = (input: {
  readonly label: string;
  readonly database: WorkspacePostgresSuiteDatabase;
  readonly dotyposReservationId: DotyposReservationId;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly finalizationResult?: ProviderPaymentFinalizationResult | undefined;
}) => {
  const fixtures = createHostFixtures(input);

  const finalizationCalls: FinalizationCall[] = [];
  const providerPaymentFinalization = Layer.succeed(
    ProviderPaymentFinalizationService,
    {
      finalizePendingProviderPayment: (request) =>
        Effect.suspend(() => {
          finalizationCalls.push({
            orderId: request.orderId,
            paymentAttemptId: request.paymentAttemptId,
          });
          if (input.finalizationResult === undefined) {
            return Effect.die(
              new Error(
                `Unexpected ProviderPaymentFinalizationService call for ${input.label}`
              )
            );
          }
          return Effect.succeed(input.finalizationResult);
        }),
    }
  );

  const layer = ReservationHoldCleanupOverServices.pipe(
    Layer.provide(
      Layer.mergeAll(
        input.database.layer,
        WorkspaceDatabaseAdvisoryLock.makeLayer(input.database.databasePool),
        fixtures.dotyposWithInvalidation,
        Layer.fresh(fixtures.analytics.layer),
        fixtures.cacheInvalidation,
        providerPaymentFinalization
      )
    )
  );

  return {
    layer,
    invalidatedTags: fixtures.invalidatedTags,
    analyticsMessages: fixtures.analytics.messages,
    finalizationCalls,
    readReservation: fixtures.readReservation,
    readPaymentAttempt: fixtures.readPaymentAttempt,
    readDotyposStatus: fixtures.readDotyposStatus,
    readOrderMirror: fixtures.readOrderMirror,
  };
};

const createPreviewHoldCleanupHost = (input: {
  readonly label: string;
  readonly prNumber: number;
  readonly database: WorkspacePostgresSuiteDatabase;
  readonly dotyposReservationId: DotyposReservationId;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly settings?: Settings;
  readonly previewProviders?: Layer.Layer<PreviewExternalProviders>;
}) => {
  const fixtures = createHostFixtures(input);
  const runtime = runtimeFor(input.prNumber, "tasks-worker");
  const publications: QueuePublication[] = [];
  const settings: Settings = input.settings ?? {
    ...runtimeSettingsFor(runtime),
    NEXI_API_ORIGIN: "https://nexi.invalid",
    NEXI_API_KEY: "synthetic-nexi-key",
  };
  const previewProviders =
    input.previewProviders ??
    previewExternalProviders({
      binding: bindingFor(runtime),
      role: "tasks-worker",
      paymentFinalization: "mock",
    });

  const layer = PreviewReservationHoldCleanup.pipe(
    Layer.provide(
      Layer.mergeAll(
        input.database.layer,
        WorkspaceDatabaseAdvisoryLock.makeLayer(input.database.databasePool),
        fixtures.dotyposWithInvalidation,
        Layer.fresh(fixtures.analytics.layer),
        fixtures.cacheInvalidation,
        collectQueuePublications(publications),
        previewProviders,
        configured(settings)
      )
    )
  );

  return {
    layer,
    publications,
    invalidatedTags: fixtures.invalidatedTags,
    analyticsMessages: fixtures.analytics.messages,
    readReservation: fixtures.readReservation,
    readPaymentAttempt: fixtures.readPaymentAttempt,
    readDotyposStatus: fixtures.readDotyposStatus,
    readOrderMirror: fixtures.readOrderMirror,
  };
};

const withHold = async (
  tracked: TrackedHostRows,
  options: SeedReservationOptions,
  finalizationResult?: ProviderPaymentFinalizationResult
) => {
  const reservation = await seedHostReservation(tracked, options);
  return {
    ...reservation,
    ...createHoldCleanupHost({
      ...reservation,
      label: options.label,
      database: tracked.database,
      finalizationResult,
    }),
  };
};

const withPreviewHold = async (
  tracked: TrackedHostRows,
  prNumber: number,
  options: SeedReservationOptions,
  overrides?: {
    readonly settings?: Settings;
    readonly previewProviders?: Layer.Layer<PreviewExternalProviders>;
  }
) => {
  const reservation = await seedHostReservation(tracked, options);
  return {
    ...reservation,
    ...createPreviewHoldCleanupHost({
      ...reservation,
      prNumber,
      label: options.label,
      database: tracked.database,
      ...overrides,
    }),
  };
};

describe.skipIf(!alphaSuiteDatabase || !betaSuiteDatabase)(
  "ReservationHoldCleanupOverServices on PostgreSQL",
  () => {
    if (!alphaSuiteDatabase || !betaSuiteDatabase) return;

    const trackedAlpha: TrackedHostRows = {
      database: alphaSuiteDatabase,
      reservationIds: [],
      mockPaymentIds: [],
      accounts: [],
    };
    const trackedBeta: TrackedHostRows = {
      database: betaSuiteDatabase,
      reservationIds: [],
      mockPaymentIds: [],
      accounts: [],
    };

    afterEach(async () => {
      await cleanupTrackedRows(trackedAlpha);
      await cleanupTrackedRows(trackedBeta);
    });

    test("releases only the unpaid hold when two workers share a reservation ID and a layer cache", async () => {
      const sharedOrderId = workspaceReservationIdSchema.make(
        "019c2000-0000-7000-8000-000000001001"
      );
      const sharedDotyposId = DotyposReservationIdSchema.make(
        "preview-shared-dotypos-1001"
      );

      const alphaHost = await withHold(trackedAlpha, {
        label: "alpha-unpaid",
        orderId: sharedOrderId,
        dotyposReservationId: sharedDotyposId,
        stage: { reservation: "held", payment: "not_started" },
        consentHistory: [
          {
            decision: "grant",
            decidedAt: expiredHoldAt.subtract({ minutes: 5 }),
          },
        ],
      });
      const betaHost = await withHold(trackedBeta, {
        label: "beta-paid",
        orderId: sharedOrderId,
        dotyposReservationId: sharedDotyposId,
        stage: { reservation: "held", payment: "paid" },
      });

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
      const ambientExpired: WorkspaceCacheTag[][] = [];
      const outcomes = await runSilent(
        withSharedMemoMapHosts(
          alphaHost,
          betaHost,
          Effect.fnUntraced(function* ({ alpha, beta }) {
            const paidOutcome = yield* beta.cancelOrderHold({
              orderId: sharedOrderId,
              holdExpiresAt: expiredHoldAt,
              checkedAt,
            });
            const unpaidOutcome = yield* alpha.cancelOrderHold({
              orderId: sharedOrderId,
              holdExpiresAt: expiredHoldAt,
              checkedAt,
            });
            return { paidOutcome, unpaidOutcome };
          })
        ).pipe(
          Effect.provideService(CacheTagExpiry, {
            expire: (tags) =>
              Effect.sync(() => {
                ambientExpired.push([...tags]);
              }),
          })
        )
      );

      expect(outcomes).toEqual({
        paidOutcome: "not_due",
        unpaidOutcome: "cancelled",
      });

      const alphaRow = await alphaHost.readReservation(sharedOrderId);
      const betaRow = await betaHost.readReservation(sharedOrderId);
      expect(alphaRow.reservationState).toBe("cancelled");
      expect(alphaRow.reservationCancelledAt).not.toBeNull();
      expect(alphaRow.paymentState).toBe("not_started");
      expect(betaRow.reservationState).toBe("held");
      expect(betaRow.reservationCancelledAt).toBeNull();
      expect(betaRow.paymentState).toBe("paid");

      const alphaMirror = await alphaHost.readOrderMirror(sharedOrderId);
      const betaMirror = await betaHost.readOrderMirror(sharedOrderId);
      expect(alphaMirror.order).toEqual(alphaMirror.expected);
      expect(betaMirror.order).toEqual(betaMirror.expected);

      expect(await alphaHost.readDotyposStatus(sharedDotyposId)).toBe(
        "CANCELLED"
      );
      expect(await betaHost.readDotyposStatus(sharedDotyposId)).toBe("NEW");

      expect(alphaHost.finalizationCalls).toEqual([]);
      expect(betaHost.finalizationCalls).toEqual([]);
      expect(alphaHost.invalidatedTags).toEqual([
        [reservationsTag, reservationRecordsTag],
      ]);
      expect(betaHost.invalidatedTags).toEqual([]);
      expect(ambientExpired).toEqual([]);

      expect(alphaHost.analyticsMessages).toMatchObject([
        {
          event: "reservation abandoned",
          distinctId: `workspace-account:${alphaHost.accountId}`,
          uuid: `${sharedOrderId}:reservation abandoned`,
          properties: { reservation_id: sharedOrderId },
        },
      ]);
      expect(alphaHost.analyticsMessages[0]?.properties).not.toHaveProperty(
        "$process_person_profile"
      );
      expect(betaHost.analyticsMessages).toEqual([]);
    });

    test("attributes each abandonment using consent in its own preview", async () => {
      const sharedOrderId = workspaceReservationIdSchema.make(
        "019c2000-0000-7000-8000-000000001002"
      );
      const sharedDotyposId = DotyposReservationIdSchema.make(
        "preview-shared-dotypos-1002"
      );

      const alphaHost = await withHold(trackedAlpha, {
        label: "alpha-consent",
        orderId: sharedOrderId,
        dotyposReservationId: sharedDotyposId,
        stage: { reservation: "held", payment: "not_started" },
        consentHistory: [
          {
            decision: "grant",
            decidedAt: expiredHoldAt.subtract({ minutes: 10 }),
          },
        ],
      });
      const betaHost = await withHold(trackedBeta, {
        label: "beta-withdrawn",
        orderId: sharedOrderId,
        dotyposReservationId: sharedDotyposId,
        stage: { reservation: "held", payment: "not_started" },
        consentHistory: [
          {
            decision: "grant",
            decidedAt: expiredHoldAt.subtract({ minutes: 15 }),
          },
          {
            decision: "withdraw",
            decidedAt: expiredHoldAt.subtract({ minutes: 5 }),
          },
        ],
      });

      await runSilent(
        withSharedMemoMapHosts(
          alphaHost,
          betaHost,
          Effect.fnUntraced(function* ({ alpha, beta }) {
            expect(
              yield* alpha.cancelOrderHold({
                orderId: sharedOrderId,
                holdExpiresAt: expiredHoldAt,
                checkedAt,
              })
            ).toBe("cancelled");

            expect(
              (yield* Effect.promise(() =>
                betaHost.readReservation(sharedOrderId)
              )).reservationState
            ).toBe("held");
            expect(
              yield* Effect.promise(() =>
                betaHost.readDotyposStatus(sharedDotyposId)
              )
            ).toBe("NEW");
            expect(betaHost.invalidatedTags).toEqual([]);
            expect(betaHost.analyticsMessages).toEqual([]);

            expect(
              yield* beta.cancelOrderHold({
                orderId: sharedOrderId,
                holdExpiresAt: expiredHoldAt,
                checkedAt,
              })
            ).toBe("cancelled");
          })
        )
      );

      expect(
        (await alphaHost.readReservation(sharedOrderId)).reservationState
      ).toBe("cancelled");
      expect(
        (await betaHost.readReservation(sharedOrderId)).reservationState
      ).toBe("cancelled");
      expect(await alphaHost.readDotyposStatus(sharedDotyposId)).toBe(
        "CANCELLED"
      );
      expect(await betaHost.readDotyposStatus(sharedDotyposId)).toBe(
        "CANCELLED"
      );
      expect(alphaHost.finalizationCalls).toEqual([]);
      expect(betaHost.finalizationCalls).toEqual([]);
      expect(alphaHost.invalidatedTags).toEqual([
        [reservationsTag, reservationRecordsTag],
      ]);
      expect(betaHost.invalidatedTags).toEqual([
        [reservationsTag, reservationRecordsTag],
      ]);

      expect(alphaHost.analyticsMessages).toMatchObject([
        {
          event: "reservation abandoned",
          distinctId: `workspace-account:${alphaHost.accountId}`,
          uuid: `${sharedOrderId}:reservation abandoned`,
          properties: { reservation_id: sharedOrderId },
        },
      ]);
      expect(alphaHost.analyticsMessages[0]?.properties).not.toHaveProperty(
        "$process_person_profile"
      );
      expect(betaHost.analyticsMessages).toMatchObject([
        {
          event: "reservation abandoned",
          distinctId: sharedOrderId,
          uuid: `${sharedOrderId}:reservation abandoned`,
          properties: {
            reservation_id: sharedOrderId,
            $process_person_profile: false,
          },
        },
      ]);
    });

    test("keeps the hold when the worker finalizes a pending payment as paid", async () => {
      const orderId = workspaceReservationIdSchema.make(
        "019c2000-0000-7000-8000-000000001003"
      );
      const dotyposReservationId = DotyposReservationIdSchema.make(
        "preview-pending-dotypos-1003"
      );

      const host = await withHold(
        trackedAlpha,
        {
          label: "pending-paid",
          orderId,
          dotyposReservationId,
          stage: { reservation: "held", payment: "pending" },
        },
        "paid"
      );

      const outcome = await runWithHost(
        host,
        Effect.flatMap(ReservationHoldCleanupService, (service) =>
          service.cancelOrderHold({
            orderId,
            holdExpiresAt: expiredHoldAt,
            checkedAt,
          })
        )
      );

      expect(outcome).toBe("skipped");
      expect(host.finalizationCalls).toEqual([
        {
          orderId: standaloneReservationOrderId(orderId),
          paymentAttemptId: requireValue(
            host.pendingAttemptId,
            "seeded pending attempt id"
          ),
        },
      ]);

      const row = await host.readReservation(orderId);
      expect(row.reservationState).toBe("held");
      expect(row.reservationCancelledAt).toBeNull();
      expect(row.paymentState).toBe("pending");
      expect(await host.readDotyposStatus(dotyposReservationId)).toBe("NEW");
      expect(host.invalidatedTags).toEqual([]);
      expect(host.analyticsMessages).toEqual([]);
    });

    test("returns not_due for a missing order without side effects", async () => {
      const missingOrderId = workspaceReservationIdSchema.make(
        "019c2000-0000-7000-8000-000000001004"
      );
      const unrelatedDotyposId = DotyposReservationIdSchema.make(
        "preview-unrelated-dotypos-1004"
      );
      const host = createHoldCleanupHost({
        label: "missing-order",
        database: trackedAlpha.database,
        dotyposReservationId: unrelatedDotyposId,
        dotyposCustomerId: DotyposCustomerIdSchema.make(
          "preview-unrelated-customer-1004"
        ),
      });

      const outcome = await runWithHost(
        host,
        Effect.flatMap(ReservationHoldCleanupService, (service) =>
          service.cancelOrderHold({
            orderId: missingOrderId,
            holdExpiresAt: expiredHoldAt,
            checkedAt,
          })
        )
      );

      expect(outcome).toBe("not_due");
      expect(await host.readDotyposStatus(unrelatedDotyposId)).toBe("NEW");
      expect(host.finalizationCalls).toEqual([]);
      expect(host.invalidatedTags).toEqual([]);
      expect(host.analyticsMessages).toEqual([]);
    });
  }
);

describe.skipIf(!alphaSuiteDatabase || !betaSuiteDatabase)(
  "PreviewReservationHoldCleanup on PostgreSQL",
  () => {
    if (!alphaSuiteDatabase || !betaSuiteDatabase) return;

    const trackedAlpha: TrackedHostRows = {
      database: alphaSuiteDatabase,
      reservationIds: [],
      mockPaymentIds: [],
      accounts: [],
    };
    const trackedBeta: TrackedHostRows = {
      database: betaSuiteDatabase,
      reservationIds: [],
      mockPaymentIds: [],
      accounts: [],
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

    afterEach(async () => {
      try {
        expect(globalFetch).not.toHaveBeenCalled();
      } finally {
        globalFetch.mockRestore();
        await cleanupTrackedRows(trackedAlpha);
        await cleanupTrackedRows(trackedBeta);
      }
    });

    test("defers an unapproved pending mock attempt before the abandonment cutoff and releases it once the cutoff passes", async () => {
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

      const orderId = workspaceReservationIdSchema.make(
        "019c2000-0000-7000-8000-000000002001"
      );
      const dotyposReservationId = DotyposReservationIdSchema.make(
        "preview-mock-unapproved-2001"
      );
      const providerOrderCreatedAt = checkedAt.subtract({ minutes: 10 });
      const holdExpiresAt = checkedAt.subtract({ minutes: 1 });
      const abandonmentCutoff = providerOrderCreatedAt.add({
        minutes: providerOrderAbandonmentTimeoutMinutes,
      });

      const host = await withPreviewHold(trackedAlpha, 1878, {
        label: "mock-unapproved",
        orderId,
        dotyposReservationId,
        holdExpiresAt,
        stage: { reservation: "held", payment: "pending" },
        consentHistory: [
          {
            decision: "grant",
            decidedAt: providerOrderCreatedAt.subtract({ minutes: 5 }),
          },
        ],
        pendingMock: {
          providerOrderId: `mock-${crypto.randomUUID()}`,
          securityToken: "1".repeat(64),
          outcome: "pending",
          providerOrderCreatedAt,
        },
      });
      const attemptId = requireValue(
        host.pendingAttemptId,
        "seeded pending mock attempt id"
      );

      // Before the 30-minute abandonment cutoff: defer without cancelling.
      const deferred = await runWithHost(
        host,
        Effect.flatMap(ReservationHoldCleanupService, (service) =>
          service.cancelOrderHold({
            orderId,
            holdExpiresAt,
            checkedAt,
          })
        )
      );
      expect(deferred).toBeInstanceOf(ProviderPaymentDeferral);
      if (deferred instanceof ProviderPaymentDeferral) {
        expect(deferred.abandonmentCutoff.equals(abandonmentCutoff)).toBe(true);
      }

      const deferredRow = await host.readReservation(orderId);
      expect(deferredRow.reservationState).toBe("held");
      expect(deferredRow.paymentState).toBe("pending");
      expect((await host.readPaymentAttempt(attemptId)).state).toBe("pending");
      expect(await host.readDotyposStatus(dotyposReservationId)).toBe("NEW");
      expect(host.publications).toEqual([]);
      expect(host.invalidatedTags).toEqual([]);
      expect(host.analyticsMessages).toEqual([]);

      // At the abandonment cutoff: expire attempt and release the hold.
      const ambientExpired: WorkspaceCacheTag[][] = [];
      const released = await runSilent(
        Effect.flatMap(ReservationHoldCleanupService, (service) =>
          service.cancelOrderHold({
            orderId,
            holdExpiresAt,
            checkedAt: abandonmentCutoff,
          })
        ).pipe(
          Effect.provide(
            Layer.merge(
              host.layer,
              Layer.succeed(CacheTagExpiry, {
                expire: (tags) =>
                  Effect.sync(() => {
                    ambientExpired.push([...tags]);
                  }),
              })
            )
          )
        )
      );
      expect(released).toBe("cancelled");

      const releasedRow = await host.readReservation(orderId);
      expect(releasedRow.reservationState).toBe("cancelled");
      expect(releasedRow.reservationCancelledAt).not.toBeNull();
      expect(releasedRow.paymentState).toBe("expired");
      const expiredAttempt = await host.readPaymentAttempt(attemptId);
      expect(expiredAttempt.state).toBe("expired");
      expect(expiredAttempt.failureCode).toBe(
        "payment_abandoned_after_provider_cutoff"
      );
      const mirror = await host.readOrderMirror(orderId);
      expect(mirror.order).toEqual(mirror.expected);
      expect(await host.readDotyposStatus(dotyposReservationId)).toBe(
        "CANCELLED"
      );
      expect(host.publications).toEqual([]);
      expect(host.invalidatedTags).toEqual([
        [reservationsTag, reservationRecordsTag],
      ]);
      expect(ambientExpired).toEqual([]);
      expect(host.analyticsMessages).toMatchObject([
        {
          event: "reservation abandoned",
          distinctId: `workspace-account:${host.accountId}`,
          uuid: `${orderId}:reservation abandoned`,
          properties: { reservation_id: orderId },
        },
      ]);
    });

    const approvedDelivery = async () => {
      const orderId = workspaceReservationIdSchema.make(
        "019c2000-0000-7000-8000-000000002021"
      );
      const customer = await seedHostReservation(trackedAlpha, {
        label: "worker-redelivery",
        orderId,
        dotyposReservationId: DotyposReservationIdSchema.make(
          "preview-mock-redelivery"
        ),
        stage: { reservation: "held", payment: "pending" },
        pendingMock: {
          providerOrderId: `mock-${crypto.randomUUID()}`,
          securityToken: "a".repeat(64),
          outcome: "approved",
          providerOrderCreatedAt: expiredHoldAt.subtract({ minutes: 5 }),
        },
      });
      const host = createHostFixtures({
        ...customer,
        label: "worker-redelivery",
        database: trackedAlpha.database,
      });
      const runtime = runtimeFor(1878, "tasks-worker");
      const ambient: QueuePublication[] = [];
      const accepted = new Set<string>();
      const messages: unknown[] = [];
      const attempts: string[] = [];
      const deliver = (
        deliveryCount: number,
        mode:
          | "missing"
          | "disabled"
          | "sibling"
          | "api"
          | "refused"
          | "lost-reply"
          | "accept",
        deadline = expiredHoldAt
      ) => {
        const transport = Object.assign(
          async (url: RequestInfo | URL, init?: RequestInit) => {
            const { task } = decodeTask(await new Request(url, init).json());
            attempts.push(task.name);
            if (mode === "refused") return new Response(null, { status: 503 });
            if (accepted.has(task.name)) {
              return Response.json(
                { error: { status: "ALREADY_EXISTS" } },
                { status: 409 }
              );
            }
            accepted.add(task.name);
            messages.push(
              JSON.parse(
                Buffer.from(task.httpRequest.body, "base64").toString("utf8")
              )
            );
            return new Response(null, {
              status: mode === "lost-reply" ? 503 : 200,
            });
          },
          { preconnect: globalThis.fetch.preconnect }
        );
        const publication =
          mode === "missing"
            ? Layer.empty
            : previewTaskPublication(
                mode === "disabled"
                  ? undefined
                  : {
                      role: mode === "api" ? "api" : "tasks-worker",
                      binding: bindingFor(
                        mode === "sibling"
                          ? runtimeFor(18780, "tasks-worker")
                          : runtime
                      ),
                      access: {
                        get: Effect.succeed("synthetic-worker"),
                        invalidate: () => Effect.void,
                      },
                      transport,
                    }
              );
        const consume = reservationHoldCleanupConsumer(
          PreviewWorkerHoldCleanup.pipe(
            Layer.provide(
              Layer.mergeAll(
                trackedAlpha.database.layer,
                WorkspaceDatabaseAdvisoryLock.makeLayer(
                  trackedAlpha.database.databasePool
                ),
                host.dotyposWithInvalidation,
                host.analytics.layer,
                host.cacheInvalidation
              )
            )
          )
        );
        return runSilent(
          consume(
            {
              payload: {
                schemaVersion: 1,
                orderId,
                reservationHoldExpiresAtIso: deadline.toString(),
                cleanupDeadlineIso: Temporal.Now.instant()
                  .add({ minutes: 5 })
                  .toString(),
              },
              topic: "workspace-reservation-hold-cleanup",
              messageId: "preview-held-payment",
              deliveryCount,
            },
            "preview"
          ).pipe(
            Effect.provide(
              Layer.mergeAll(
                publication,
                previewExternalProviders({
                  binding: bindingFor(runtime),
                  role: "tasks-worker",
                  paymentFinalization: "mock",
                }),
                configured(runtimeSettingsFor(runtime)),
                collectQueuePublications(ambient)
              )
            )
          )
        );
      };
      return {
        ...host,
        ...customer,
        deliver,
        accepted,
        messages,
        attempts,
        ambient,
        attemptId: requireValue(
          customer.pendingAttemptId,
          "pending mock attempt"
        ),
      };
    };

    test.each(["missing", "disabled", "sibling", "api"] as const)(
      "refuses a %s worker publisher before marking a hold paid",
      async (mode) => {
        const host = await approvedDelivery();
        const before = await host.readReservation(host.orderId);
        const attempt = await host.readPaymentAttempt(host.attemptId);
        expect(await host.deliver(1, mode)).toMatchObject({
          _tag: "Failed",
          action: { _tag: "RetryDefault" },
        });
        expect(await host.readReservation(host.orderId)).toEqual(before);
        expect(await host.readPaymentAttempt(host.attemptId)).toEqual(attempt);
        expect(host.attempts).toEqual([]);
        expect(host.ambient).toEqual([]);
        expect(host.analytics.messages).toEqual([]);
        expect(host.invalidatedTags).toEqual([]);
        expect(await host.readDotyposStatus(host.dotyposReservationId)).toBe(
          "NEW"
        );
      }
    );

    test.each(["refused", "lost-reply"] as const)(
      "redelivers a %s fulfillment publication for the same paid hold",
      async (mode) => {
        const host = await approvedDelivery();
        expect(await host.deliver(1, mode)).toMatchObject({
          _tag: "Failed",
          action: { _tag: "RetryDefault" },
        });
        const paid = await host.readReservation(host.orderId);
        expect(paid).toMatchObject({
          paymentState: "paid",
          fulfillmentState: "not_started",
          reservationState: "held",
          reservationCancelledAt: null,
        });
        expect(host.accepted.size).toBe(mode === "refused" ? 0 : 1);
        expect(host.attempts).toHaveLength(1);
        expect(
          host.attempts[0]?.endsWith(
            `/tasks/${taskId(`paid-fulfillment:${host.orderId}`)}`
          )
        ).toBe(true);
        expect(
          (
            await host.deliver(
              2,
              "accept",
              expiredHoldAt.subtract({ seconds: 1 })
            )
          )._tag
        ).toBe("Handled");
        expect(host.attempts).toHaveLength(1);
        expect(await host.deliver(2, "refused")).toMatchObject({
          _tag: "Failed",
          action: { _tag: "RetryDefault" },
        });
        expect((await host.deliver(3, "accept"))._tag).toBe("Handled");
        expect((await host.deliver(4, "accept"))._tag).toBe("Handled");
        expect(host.attempts).toHaveLength(4);
        expect(new Set(host.attempts)).toEqual(host.accepted);
        expect(host.accepted.size).toBe(1);
        expect(host.messages).toEqual([{ orderId: host.orderId }]);
        expect(await host.readReservation(host.orderId)).toEqual(paid);
        expect((await host.readPaymentAttempt(host.attemptId)).state).toBe(
          "paid"
        );
        expect(await host.readDotyposStatus(host.dotyposReservationId)).toBe(
          "NEW"
        );
        expect(
          host.analytics.messages.filter(
            (entry) => entry.event === "payment completed"
          )
        ).toHaveLength(1);
        expect(host.ambient).toEqual([]);
        expect(host.invalidatedTags).toEqual([]);
      }
    );

    test.each(["processing", "refunding", "nexi", "staff"] as const)(
      "does not retry the fulfillment handoff after the paid hold changes to %s",
      async (stage) => {
        const host = await approvedDelivery();
        expect((await host.deliver(1, "refused"))._tag).toBe("Failed");
        expect(host.attempts).toHaveLength(1);
        const db = trackedAlpha.database.db;
        if (stage === "processing" || stage === "staff") {
          await db
            .update(workspaceReservations)
            .set(
              stage === "processing"
                ? { fulfillmentState: "processing" }
                : { holdOutcome: "left_for_staff" }
            )
            .where(eq(workspaceReservations.id, host.orderId))
            .pipe(Effect.runPromise);
        } else {
          await db
            .update(paymentAttempts)
            .set(
              stage === "refunding"
                ? { refundState: "required" }
                : { provider: "nexi" }
            )
            .where(eq(paymentAttempts.id, host.attemptId))
            .pipe(Effect.runPromise);
        }
        const before = await host.readReservation(host.orderId);
        expect((await host.deliver(2, "accept"))._tag).toBe("Handled");
        expect(host.attempts).toHaveLength(1);
        expect(host.accepted.size).toBe(0);
        expect(await host.readReservation(host.orderId)).toEqual(before);
        expect(host.ambient).toEqual([]);
        expect(host.invalidatedTags).toEqual([]);
        expect(await host.readDotyposStatus(host.dotyposReservationId)).toBe(
          "NEW"
        );
      }
    );

    test("finalizes an approved-but-unnotified mock attempt as paid, keeps the hold, and queues fulfillment", async () => {
      const orderId = workspaceReservationIdSchema.make(
        "019c2000-0000-7000-8000-000000002002"
      );
      const dotyposReservationId = DotyposReservationIdSchema.make(
        "preview-mock-approved-2002"
      );
      const providerOrderId = `mock-${crypto.randomUUID()}`;
      const providerOrderCreatedAt = expiredHoldAt.subtract({ minutes: 5 });

      const host = await withPreviewHold(trackedAlpha, 1878, {
        label: "mock-approved",
        orderId,
        dotyposReservationId,
        stage: { reservation: "held", payment: "pending" },
        consentHistory: [
          {
            decision: "grant",
            decidedAt: providerOrderCreatedAt.subtract({ minutes: 5 }),
          },
        ],
        pendingMock: {
          providerOrderId,
          securityToken: "2".repeat(64),
          outcome: "approved",
          providerOrderCreatedAt,
        },
      });
      const attemptId = requireValue(
        host.pendingAttemptId,
        "seeded approved mock attempt id"
      );

      const ambientExpired: WorkspaceCacheTag[][] = [];
      const outcome = await runSilent(
        Effect.flatMap(ReservationHoldCleanupService, (service) =>
          service.cancelOrderHold({
            orderId,
            holdExpiresAt: expiredHoldAt,
            checkedAt,
          })
        ).pipe(
          Effect.provide(
            Layer.merge(
              host.layer,
              Layer.succeed(CacheTagExpiry, {
                expire: (tags) =>
                  Effect.sync(() => {
                    ambientExpired.push([...tags]);
                  }),
              })
            )
          )
        )
      );

      expect(outcome).toBe("skipped");

      const row = await host.readReservation(orderId);
      expect(row.reservationState).toBe("held");
      expect(row.reservationCancelledAt).toBeNull();
      expect(row.paymentState).toBe("paid");
      expect(row.paidAt).not.toBeNull();
      expect(row.fulfillmentState).toBe("not_started");

      const attempt = await host.readPaymentAttempt(attemptId);
      expect(attempt.state).toBe("paid");
      expect(attempt.lastProviderOperationId).toBe(providerOrderId);
      expect(attempt.lastProviderStatus).toBe("succeeded");

      const mirror = await host.readOrderMirror(orderId);
      expect(mirror.order).toEqual(mirror.expected);
      expect(await host.readDotyposStatus(dotyposReservationId)).toBe("NEW");
      expect(host.invalidatedTags).toEqual([]);
      expect(ambientExpired).toEqual([]);
      expect(host.publications).toEqual([
        {
          topic: "workspace-paid-fulfillment",
          message: { orderId },
          options: {
            idempotencyKey: `paid-fulfillment:${orderId}`,
            retentionSeconds: 24 * 60 * 60,
          },
        },
      ]);
      expect(host.analyticsMessages).toMatchObject([
        {
          event: "payment completed",
          distinctId: `workspace-account:${host.accountId}`,
          uuid: `${attemptId}:payment completed`,
          properties: {
            reservation_id: orderId,
            payment_attempt_id: attemptId,
            provider: "mock",
            currency: "CZK",
            revenue: 290,
          },
        },
      ]);
    });

    test("verifies identical reservation, attempt, and mock session IDs independently across two preview hosts sharing one MemoMap", async () => {
      const sharedOrderId = workspaceReservationIdSchema.make(
        "019c2000-0000-7000-8000-000000002003"
      );
      const sharedDotyposId = DotyposReservationIdSchema.make(
        "preview-shared-mock-dotypos-2003"
      );
      const sharedAttemptId = paymentAttemptIdSchema.make(
        "preview-shared-mock-attempt-2003"
      );
      const sharedProviderOrderId = `mock-${crypto.randomUUID()}`;
      const sharedToken = "3".repeat(64);
      const providerOrderCreatedAt = expiredHoldAt.subtract({ minutes: 5 });

      const alphaHost = await withPreviewHold(trackedAlpha, 1878, {
        label: "alpha-mock-approved",
        orderId: sharedOrderId,
        dotyposReservationId: sharedDotyposId,
        stage: { reservation: "held", payment: "pending" },
        consentHistory: [
          {
            decision: "grant",
            decidedAt: providerOrderCreatedAt.subtract({ minutes: 10 }),
          },
        ],
        pendingMock: {
          attemptId: sharedAttemptId,
          providerOrderId: sharedProviderOrderId,
          securityToken: sharedToken,
          outcome: "approved",
          providerOrderCreatedAt,
        },
      });
      const betaHost = await withPreviewHold(trackedBeta, 18780, {
        label: "beta-mock-pending",
        orderId: sharedOrderId,
        dotyposReservationId: sharedDotyposId,
        stage: { reservation: "held", payment: "pending" },
        consentHistory: [
          {
            decision: "grant",
            decidedAt: providerOrderCreatedAt.subtract({ minutes: 15 }),
          },
          {
            decision: "withdraw",
            decidedAt: providerOrderCreatedAt.subtract({ minutes: 5 }),
          },
        ],
        pendingMock: {
          attemptId: sharedAttemptId,
          providerOrderId: sharedProviderOrderId,
          securityToken: sharedToken,
          outcome: "pending",
          providerOrderCreatedAt,
        },
      });

      const ambientExpired: WorkspaceCacheTag[][] = [];
      const outcomes = await runSilent(
        withSharedMemoMapHosts(
          alphaHost,
          betaHost,
          Effect.fnUntraced(function* ({ alpha, beta }) {
            const alphaOutcome = yield* alpha.cancelOrderHold({
              orderId: sharedOrderId,
              holdExpiresAt: expiredHoldAt,
              checkedAt,
            });

            // Beta stays untouched until its own worker runs.
            expect(
              (yield* Effect.promise(() =>
                betaHost.readReservation(sharedOrderId)
              )).paymentState
            ).toBe("pending");
            expect(
              yield* Effect.promise(() =>
                betaHost.readDotyposStatus(sharedDotyposId)
              )
            ).toBe("NEW");
            expect(betaHost.publications).toEqual([]);
            expect(betaHost.invalidatedTags).toEqual([]);
            expect(betaHost.analyticsMessages).toEqual([]);

            const betaOutcome = yield* beta.cancelOrderHold({
              orderId: sharedOrderId,
              holdExpiresAt: expiredHoldAt,
              checkedAt,
            });
            return { alphaOutcome, betaOutcome };
          })
        ).pipe(
          Effect.provideService(CacheTagExpiry, {
            expire: (tags) =>
              Effect.sync(() => {
                ambientExpired.push([...tags]);
              }),
          })
        )
      );

      expect(outcomes).toEqual({
        alphaOutcome: "skipped",
        betaOutcome: "cancelled",
      });

      const alphaRow = await alphaHost.readReservation(sharedOrderId);
      const betaRow = await betaHost.readReservation(sharedOrderId);
      expect(alphaRow.reservationState).toBe("held");
      expect(alphaRow.paymentState).toBe("paid");
      expect((await alphaHost.readPaymentAttempt(sharedAttemptId)).state).toBe(
        "paid"
      );
      expect(await alphaHost.readDotyposStatus(sharedDotyposId)).toBe("NEW");
      expect(alphaHost.publications).toEqual([
        {
          topic: "workspace-paid-fulfillment",
          message: { orderId: sharedOrderId },
          options: {
            idempotencyKey: `paid-fulfillment:${sharedOrderId}`,
            retentionSeconds: 24 * 60 * 60,
          },
        },
      ]);
      expect(alphaHost.invalidatedTags).toEqual([]);
      expect(alphaHost.analyticsMessages).toMatchObject([
        {
          event: "payment completed",
          distinctId: `workspace-account:${alphaHost.accountId}`,
          uuid: `${sharedAttemptId}:payment completed`,
        },
      ]);

      expect(betaRow.reservationState).toBe("cancelled");
      expect(betaRow.paymentState).toBe("expired");
      expect((await betaHost.readPaymentAttempt(sharedAttemptId)).state).toBe(
        "expired"
      );
      expect(await betaHost.readDotyposStatus(sharedDotyposId)).toBe(
        "CANCELLED"
      );
      expect(betaHost.publications).toEqual([]);
      expect(betaHost.invalidatedTags).toEqual([
        [reservationsTag, reservationRecordsTag],
      ]);
      expect(betaHost.analyticsMessages).toMatchObject([
        {
          event: "reservation abandoned",
          distinctId: sharedOrderId,
          uuid: `${sharedOrderId}:reservation abandoned`,
          properties: {
            reservation_id: sharedOrderId,
            $process_person_profile: false,
          },
        },
      ]);

      const alphaMirror = await alphaHost.readOrderMirror(sharedOrderId);
      const betaMirror = await betaHost.readOrderMirror(sharedOrderId);
      expect(alphaMirror.order).toEqual(alphaMirror.expected);
      expect(betaMirror.order).toEqual(betaMirror.expected);
      expect(ambientExpired).toEqual([]);
    });

    test("keeps Nexi unavailable on a verified preview worker without contacting Nexi or cancelling the hold", async () => {
      const orderId = workspaceReservationIdSchema.make(
        "019c2000-0000-7000-8000-000000002004"
      );
      const dotyposReservationId = DotyposReservationIdSchema.make(
        "preview-nexi-refused-2004"
      );

      const host = await withPreviewHold(trackedAlpha, 1878, {
        label: "nexi-refused",
        orderId,
        dotyposReservationId,
        stage: { reservation: "held", payment: "pending" },
      });

      const outcome = await runSilent(
        Effect.flatMap(ReservationHoldCleanupService, (service) =>
          service.cancelOrderHold({
            orderId,
            holdExpiresAt: expiredHoldAt,
            checkedAt,
          })
        ).pipe(Effect.provide(host.layer), Effect.result)
      );

      expect(outcome).toMatchObject({
        _tag: "Failure",
        failure: {
          _tag: "ReservationHoldCleanupError",
          message: "The payment provider could not be asked.",
        },
      });

      const row = await host.readReservation(orderId);
      expect(row.reservationState).toBe("held");
      expect(row.paymentState).toBe("pending");
      expect(row.failureCode).toBe(
        "payment_outcome_unconfirmed_before_cleanup"
      );
      expect(await host.readDotyposStatus(dotyposReservationId)).toBe("NEW");
      expect(host.publications).toEqual([]);
      expect(host.invalidatedTags).toEqual([]);
      expect(host.analyticsMessages).toEqual([]);
    });

    test("refuses unauthorized, mismatched, wrong-role, wrong-stage, and forged contexts before any DB write or provider action", async () => {
      const workerRuntime = runtimeFor(1878, "tasks-worker");
      const siblingWorker = runtimeFor(18780, "tasks-worker");
      const apiRuntime = runtimeFor(1878, "api");
      const workerSettings = runtimeSettingsFor(workerRuntime);

      const refusedCases: readonly {
        readonly label: string;
        readonly settings: Settings;
        readonly previewProviders: Layer.Layer<PreviewExternalProviders>;
      }[] = [
        {
          label: "omitted-opt-in",
          settings: workerSettings,
          previewProviders: previewExternalProviders({
            binding: bindingFor(workerRuntime),
            role: "tasks-worker",
          }),
        },
        {
          label: "api-checkout-only",
          settings: runtimeSettingsFor(apiRuntime),
          previewProviders: previewExternalProviders({
            binding: bindingFor(apiRuntime),
            role: "api",
            checkoutPayment: "mock",
          }),
        },
        {
          label: "api-untyped-finalization",
          settings: runtimeSettingsFor(apiRuntime),
          previewProviders: Reflect.apply(previewExternalProviders, undefined, [
            {
              binding: bindingFor(apiRuntime),
              role: "api",
              paymentFinalization: "mock",
            },
          ]),
        },
        {
          label: "mismatched-pr",
          settings: runtimeSettingsFor(siblingWorker),
          previewProviders: previewExternalProviders({
            binding: bindingFor(workerRuntime),
            role: "tasks-worker",
            paymentFinalization: "mock",
          }),
        },
        {
          label: "wrong-stage-production",
          settings: {
            ...workerSettings,
            WORKSPACE_DEPLOYMENT_STAGE: "production",
          },
          previewProviders: previewExternalProviders({
            binding: bindingFor(workerRuntime),
            role: "tasks-worker",
            paymentFinalization: "mock",
          }),
        },
        {
          label: "undefined-service",
          settings: workerSettings,
          previewProviders: previewExternalProviders(undefined),
        },
        {
          label: "forged-service",
          settings: workerSettings,
          previewProviders: Reflect.apply(Layer.succeed, undefined, [
            PreviewExternalProviders,
            {},
          ]),
        },
      ];

      const orderId = workspaceReservationIdSchema.make(
        "019c2000-0000-7000-8000-000000002005"
      );
      const dotyposReservationId = DotyposReservationIdSchema.make(
        "preview-refused-dotypos-2005"
      );
      const providerOrderCreatedAt = expiredHoldAt.subtract({ minutes: 5 });
      const seeded = await seedHostReservation(trackedAlpha, {
        label: "refused-shared",
        orderId,
        dotyposReservationId,
        stage: { reservation: "held", payment: "pending" },
        pendingMock: {
          providerOrderId: `mock-${crypto.randomUUID()}`,
          securityToken: "5".repeat(64),
          outcome: "approved",
          providerOrderCreatedAt,
        },
      });
      const attemptId = requireValue(
        seeded.pendingAttemptId,
        "seeded refused attempt id"
      );

      for (const refusedCase of refusedCases) {
        const host = createPreviewHoldCleanupHost({
          ...seeded,
          prNumber: 1878,
          label: refusedCase.label,
          database: trackedAlpha.database,
          settings: {
            ...refusedCase.settings,
            NEXI_API_ORIGIN: "https://nexi.invalid",
            NEXI_API_KEY: "synthetic-nexi-key",
          },
          previewProviders: refusedCase.previewProviders,
        });

        const result = await runSilent(
          Effect.flatMap(ReservationHoldCleanupService, (service) =>
            service.cancelOrderHold({
              orderId,
              holdExpiresAt: expiredHoldAt,
              checkedAt,
            })
          ).pipe(Effect.provide(host.layer), Effect.result)
        );

        expect(result).toMatchObject({
          _tag: "Failure",
          failure: {
            _tag: "ConfigError",
            cause: {
              _tag: "SourceError",
              message:
                'Preview external provider "paymentFinalization" is disabled for this runtime.',
            },
          },
        });

        const row = await host.readReservation(orderId);
        expect(row.reservationState).toBe("held");
        expect(row.paymentState).toBe("pending");
        expect(row.reservationCancelledAt).toBeNull();
        expect(row.paidAt).toBeNull();
        expect((await host.readPaymentAttempt(attemptId)).state).toBe(
          "pending"
        );
        expect(await host.readDotyposStatus(dotyposReservationId)).toBe("NEW");
        expect(host.publications).toEqual([]);
        expect(host.invalidatedTags).toEqual([]);
        expect(host.analyticsMessages).toEqual([]);
      }
    });
  }
);
