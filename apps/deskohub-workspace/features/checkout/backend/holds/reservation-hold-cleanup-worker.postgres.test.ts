import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  describe,
  expect,
  expectTypeOf,
  test,
} from "bun:test";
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
import {
  type ProviderPaymentFinalizationResult,
  ProviderPaymentFinalizationService,
} from "@deskohub/workspace-backend/features/checkout/backend/payment/provider-payment-finalization.service";
import type { ServerAnalytics } from "@deskohub/workspace-backend/shared/backend/analytics/server-analytics.service";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import { CacheTagExpiry } from "@deskohub/workspace-backend/shared/cache-tag-expiry";
import { ReservationWriteInvalidation } from "@deskohub/workspace-backend/shared/dotypos-reservation-write-invalidation";
import { ReservationHoldCleanupOverServices } from "@deskohub/workspace-backend/workers/reservation-hold-cleanup";
import {
  type WorkspaceCacheTag,
  workspaceCacheTag,
  workspaceCacheTags,
} from "@deskohub/workspace-rpc/cache-tags";
import { eq, inArray } from "drizzle-orm";
import { Context, Effect, Layer, Logger, Option } from "effect";
import { WorkspaceDatabaseAdvisoryLock } from "@/db/postgres-advisory-lock";
import {
  accountAnalyticsConsentDecisions,
  customerAccounts,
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
  readonly accounts: {
    readonly accountId: CustomerAccountId;
    readonly email: string;
  }[];
};

type ConsentHistoryEntry = {
  readonly decision: AnalyticsConsentDecision;
  readonly decidedAt: Temporal.Instant;
};

type SeedReservationOptions = {
  readonly label: string;
  readonly orderId: WorkspaceReservationId;
  readonly dotyposReservationId: DotyposReservationId;
  readonly stage: ReservationFixtureStage;
  readonly consentHistory?: readonly ConsentHistoryEntry[];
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

const runWithHost = <A, E>(
  host: ReturnType<typeof createHoldCleanupHost>,
  effect: Effect.Effect<A, E, ReservationHoldCleanupService>
) =>
  Effect.runPromise(
    effect.pipe(Effect.provide(Layer.merge(host.layer, Logger.layer([]))))
  );

const withSharedMemoMapHosts = <A, E>(
  alphaHost: ReturnType<typeof createHoldCleanupHost>,
  betaHost: ReturnType<typeof createHoldCleanupHost>,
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
  const reservation = await fixtures
    .reservation({
      stage: options.stage,
      author: account.accountId,
      customer: dotyposCustomerId,
      at: expiredHoldAt,
      overrides: {
        id: options.orderId,
        dotyposReservationId: options.dotyposReservationId,
        reservationHoldExpiresAt: expiredHoldAt,
      },
    })
    .pipe(Effect.runPromise);
  tracked.reservationIds.push(reservation.id);

  let pendingAttemptId: PaymentAttemptId | undefined;
  if (options.stage.payment === "pending") {
    const attemptId = paymentAttemptIdSchema.make(
      `preview-attempt-${options.label}-${crypto.randomUUID()}`
    );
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
        state: "pending",
        amountValue: 29_000,
        amountExponent: 2,
        currency: "CZK",
      })
      .pipe(Effect.runPromise);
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

const createHoldCleanupHost = (input: {
  readonly label: string;
  readonly database: WorkspacePostgresSuiteDatabase;
  readonly dotyposReservationId: DotyposReservationId;
  readonly dotyposCustomerId: DotyposCustomerId;
  readonly finalizationResult?: ProviderPaymentFinalizationResult | undefined;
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
        dotyposWithInvalidation,
        Layer.fresh(analytics.layer),
        cacheInvalidation,
        providerPaymentFinalization
      )
    )
  );

  const readReservation = async (id: WorkspaceReservationId) => {
    const [row] = await input.database.db
      .select()
      .from(workspaceReservations)
      .where(eq(workspaceReservations.id, id))
      .pipe(Effect.runPromise);
    return requireValue(row, `${input.label} reservation row`);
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
    layer,
    invalidatedTags,
    analyticsMessages: analytics.messages,
    finalizationCalls,
    readReservation,
    readDotyposStatus,
    readOrderMirror,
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

describe.skipIf(!alphaSuiteDatabase || !betaSuiteDatabase)(
  "ReservationHoldCleanupOverServices on PostgreSQL",
  () => {
    if (!alphaSuiteDatabase || !betaSuiteDatabase) return;

    const trackedAlpha: TrackedHostRows = {
      database: alphaSuiteDatabase,
      reservationIds: [],
      accounts: [],
    };
    const trackedBeta: TrackedHostRows = {
      database: betaSuiteDatabase,
      reservationIds: [],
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
