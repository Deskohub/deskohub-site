import { requireValue } from "@/shared/testing/require-value.test-utils";
import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  test,
} from "bun:test";
import { AdminPaymentsRpcHandlersOver } from "@deskohub/workspace-backend/features/administration/admin-payments-rpc-handlers";
import { PaymentAdministrationService } from "@deskohub/workspace-backend/features/administration/payment-administration.service";
import { FioPaymentSettlementRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/fio-payment-settlement.repository";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import {
  observingConfig,
  withAmbientEnv,
} from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Cause, Effect, Layer, Predicate } from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import type { FioStaffSettlement } from "@/features/checkout/backend/repositories/fio-payment-settlement.repository";
import { originOf } from "@/shared/rpc/preview-cache-receiver.test-utils";
import {
  bootWorld,
  recordsFor,
} from "@/shared/rpc/preview-frontend-bootstrap.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import {
  conflictingAmbientConfig,
  makeGate,
} from "@/shared/rpc/preview-frontend-request.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { bindingFor } from "@/shared/rpc/preview-frontend-startup.test-utils";
import { pageOutcome } from "@/shared/testing/page-outcome.test-utils";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";
import { administrationHref } from "./administration-href";
import { fioDiscrepancy, fioPendingRefund } from "./fio-settlement.fixtures";
import { m } from "./i18n";
import {
  administrationHeaders,
  administrationPreviewFixtures,
} from "./installed-administration.test-utils";
import {
  installedPendingRefund,
  installedUnmatchedTransfer,
  syntheticAdministratorUser,
  syntheticNoisyCookies,
  syntheticOtherSessionCookie,
  syntheticSessionCookie,
} from "./installed-settlement-queue.test-utils";
import {
  conflictingPaymentAmbientEnv,
  type InstalledSettlementRecordsApiOptions,
  installedOrderId,
  installedOrderRefundable,
  installedUnmatchedRefundable,
  serveInstalledSettlementRecordsApi,
  serveLegacyFioOrderMovementsApi,
  siblingOrderId,
  siblingOrderRefundable,
  syntheticInvalidatedTag,
} from "./installed-settlement-records.test-utils";
import { monitorWebsiteProviders } from "./website-providers.test-utils";

const localAccess = mockAdministratorAccess("installed-settlement-records");

let connectionCalls = 0;
let requestLocale = "cs-CZ";
const updatedTags: string[] = [];
const revalidatedPaths: string[] = [];
const localListForOrderCalls: string[] = [];
const localManualRefundCalls: string[] = [];
const requestHeaders = administrationHeaders("/cs-CZ/admin/orders");

mock.module("server-only", () => ({}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => undefined,
  connection: async () => {
    connectionCalls += 1;
  },
}));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  headers: requestHeaders.read,
}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve(requestLocale),
}));
const nextCache = await import("next/cache");
mock.module("next/cache", () => ({
  ...nextCache,
  updateTag: (tag: string) => {
    updatedTags.push(tag);
  },
}));
mock.module("@/features/i18n/server/revalidate-localized-path", () => ({
  revalidateLocalizedPath: (path: string) => {
    revalidatedPaths.push(path);
  },
}));

const expectNoWebsiteProviders = await monitorWebsiteProviders();

const settlementRepositoryModule = await import(
  "@deskohub/workspace-backend/features/checkout/backend/repositories/fio-payment-settlement.repository"
);
const originalRepositoryDefault =
  settlementRepositoryModule.FioPaymentSettlementRepository.Default;
let localRefundRow: FioStaffSettlement = fioPendingRefund;

mock.module(
  "@deskohub/workspace-backend/features/checkout/backend/repositories/fio-payment-settlement.repository",
  () => ({
    ...settlementRepositoryModule,
    FioPaymentSettlementRepository: Object.assign(
      settlementRepositoryModule.FioPaymentSettlementRepository,
      {
        Default: Layer.mock(
          settlementRepositoryModule.FioPaymentSettlementRepository
        )({
          listForStaff: () => Effect.succeed([fioDiscrepancy]),
          listForOrder: (orderId: string) =>
            Effect.sync((): FioStaffSettlement[] => {
              localListForOrderCalls.push(orderId);
              return [fioPendingRefund];
            }),
          markManualRefunded: (id: string, refundedAt: Temporal.Instant) =>
            Effect.sync(() => {
              localManualRefundCalls.push(id);
              if (id !== localRefundRow.id) return null;
              localRefundRow = {
                ...localRefundRow,
                disposition: "refunded",
                refundedAt,
                canRecordRefund: false,
              };
              return localRefundRow;
            }),
        }),
      }
    ),
  })
);

const { loadAdministrationFioMovements } = await import(
  "./fio-settlement-page-data.server"
);
const { recordFioManualRefund } = await import("./fio-refund-action");

const { openBootSession, disposables, openAdministrationPreview } =
  administrationPreviewFixtures();
const workspaceLogs = captureWorkspaceLogs();

const syntheticDbError = (message: string) =>
  new EffectDrizzleQueryError({
    query: "select 1",
    params: [],
    cause: Cause.fail(new Error(message)),
  });

const signedInAdminSession: InstalledSettlementRecordsApiOptions["getSession"] =
  async (headers) =>
    headers.get("cookie") === syntheticSessionCookie
      ? { user: syntheticAdministratorUser }
      : null;

const openInstalledRecordsPreview = (
  target: PreviewProofTarget,
  options: InstalledSettlementRecordsApiOptions
) =>
  openAdministrationPreview(
    target,
    serveInstalledSettlementRecordsApi(
      {
        AdminPaymentsRpcHandlersOver,
        PaymentAdministrationService,
        FioPaymentSettlementRepository,
        CacheInvalidation,
        observingConfig,
        recordAdministratorAccess,
      },
      target,
      options,
      disposables
    )
  );

const runInstalledRequest = <A>(
  preview: Pick<
    Awaited<ReturnType<typeof openInstalledRecordsPreview>>,
    "origin" | "session"
  >,
  run: () => Promise<A>,
  options: {
    readonly cookie?: string;
    readonly adminPath?: string;
    readonly refererPath?: string;
  } = {}
) => {
  const adminPath =
    options.adminPath ?? `/cs-CZ/admin/orders/${installedOrderId}`;
  const refererPath = options.refererPath ?? adminPath;
  const headers = new Headers({
    "x-deskohub-administration-path": adminPath,
    referer: `${preview.origin}${refererPath}`,
    ...(options.cookie !== undefined && { cookie: options.cookie }),
  });
  return withPreviewFrontendSession(
    preview.session,
    new Request(`${preview.origin}${adminPath}`),
    () => requestHeaders.run(headers, run)
  );
};

const expectNoLocalWebsiteTouches = () => {
  expect(localAccess.reads()).toBe(0);
  expect(localAccess.recordedActions()).toEqual([]);
  expect(localListForOrderCalls).toEqual([]);
  expect(localManualRefundCalls).toEqual([]);
  expectNoWebsiteProviders();
};

const expectFailedClosed = async (load: () => Promise<unknown>) => {
  const failure = await load().then(
    () => undefined,
    (cause: unknown) => cause
  );
  expect(failure).toBeDefined();
  const digest = Predicate.hasProperty(failure, "digest")
    ? String(failure.digest)
    : "";
  expect(digest).not.toStartWith("NEXT_");
};

const expectNoAuthValuesInLogs = () => {
  const serialized = JSON.stringify(workspaceLogs.records());
  expect(serialized).not.toContain(syntheticSessionCookie);
  expect(serialized).not.toContain(syntheticOtherSessionCookie);
  expect(serialized).not.toContain(syntheticAdministratorUser.email);
  expect(serialized).not.toContain(syntheticAdministratorUser.id);
  expect(serialized).not.toContain(syntheticAdministratorUser.name);
};

afterAll(() => {
  settlementRepositoryModule.FioPaymentSettlementRepository.Default =
    originalRepositoryDefault;
});

beforeEach(() => {
  localAccess.reset();
  connectionCalls = 0;
  requestLocale = "cs-CZ";
  updatedTags.length = 0;
  revalidatedPaths.length = 0;
  localListForOrderCalls.length = 0;
  localManualRefundCalls.length = 0;
  localRefundRow = fioPendingRefund;
});

afterEach(() => {
  expectNoAuthValuesInLogs();
  workspaceLogs.reset();
});

describe("installed dashboard stored order movements and manual refund action", () => {
  test("reads order movements and records order-linked, replayed, and unmatched manual refunds via paired API without local auth, DB, providers, or ambient config reads", async () => {
    localAccess.set("signed-out");
    const settlements = new Map<string, FioStaffSettlement>([
      [installedOrderRefundable.id, installedOrderRefundable],
      [installedUnmatchedRefundable.id, installedUnmatchedRefundable],
    ]);

    const preview = await openInstalledRecordsPreview(own, {
      getSession: signedInAdminSession,
      invalidateTags: [syntheticInvalidatedTag],
      listForOrder: (orderId) =>
        Effect.succeed(
          orderId === installedOrderId ? [installedPendingRefund] : []
        ),
      markManualRefunded: (id, refundedAt) =>
        Effect.sync(() => {
          const current = settlements.get(id);
          if (!current) return null;
          if (current.disposition === "refunded") return current;
          const updated: FioStaffSettlement = {
            ...current,
            disposition: "refunded",
            refundedAt,
            canRecordRefund: false,
          };
          settlements.set(id, updated);
          return updated;
        }),
    });

    const result = await withAmbientEnv(conflictingPaymentAmbientEnv, () =>
      runInstalledRequest(
        preview,
        async () => {
          const csMovements =
            await loadAdministrationFioMovements(installedOrderId);
          requestLocale = "en-US";
          const enMovements =
            await loadAdministrationFioMovements(installedOrderId);
          const malformedOrder =
            await loadAdministrationFioMovements("not-a-uuid");

          const firstRefund = await recordFioManualRefund({
            settlementId: installedOrderRefundable.id,
          });
          const originalRefundedAt =
            settlements.get(installedOrderRefundable.id)?.refundedAt ?? null;
          const replayRefund = await recordFioManualRefund({
            settlementId: installedOrderRefundable.id,
          });
          const unmatchedRefund = await recordFioManualRefund({
            settlementId: installedUnmatchedRefundable.id,
          });

          const malformedId = await recordFioManualRefund({
            settlementId: "invalid",
          });
          const forgedInput = {
            settlementId: installedOrderRefundable.id,
            refundedAt: "1900-01-01T12:00:00Z",
          };
          const forged = await recordFioManualRefund(forgedInput);

          return {
            csMovements,
            enMovements,
            malformedOrder,
            firstRefund,
            originalRefundedAt,
            replayRefund,
            unmatchedRefund,
            malformedId,
            forged,
          };
        },
        {
          cookie: syntheticNoisyCookies,
          adminPath: `/cs-CZ/admin/orders/${installedOrderId}`,
          refererPath: `/en-US/admin/orders/${installedOrderId}`,
        }
      )
    );

    expect(result.csMovements).toEqual([installedPendingRefund]);
    expect(result.csMovements[0]?.observedAt).toBeInstanceOf(Temporal.Instant);
    expect(result.csMovements[0]?.refundedAt).toBeInstanceOf(Temporal.Instant);
    expect(result.enMovements).toEqual([installedPendingRefund]);
    expect(result.malformedOrder).toEqual([]);

    expect(result.originalRefundedAt).toBeInstanceOf(Temporal.Instant);
    const originalTimestamp = requireValue(
      result.originalRefundedAt
    ).toString();
    expect(result.firstRefund).toEqual({
      data: {
        orderId: installedOrderId,
        refundedAt: originalTimestamp,
      },
    });
    expect(result.replayRefund).toEqual({
      data: {
        orderId: installedOrderId,
        refundedAt: originalTimestamp,
      },
    });
    expect(result.unmatchedRefund).toEqual({
      data: {
        orderId: null,
        refundedAt: requireValue(
          settlements.get(installedUnmatchedRefundable.id)?.refundedAt
        ).toString(),
      },
    });

    expect(result.malformedId).toHaveProperty("validationErrors");
    expect(result.forged).toHaveProperty("validationErrors");

    expect(updatedTags).toEqual([
      syntheticInvalidatedTag,
      syntheticInvalidatedTag,
      syntheticInvalidatedTag,
    ]);
    const orderPaths = [
      administrationHref("/[locale]/admin"),
      administrationHref("/[locale]/admin/orders"),
      administrationHref("/[locale]/admin/orders/[orderId]", {
        orderId: installedOrderId,
      }),
      administrationHref("/[locale]/admin/reservations/[reservationId]", {
        reservationId: installedOrderId,
      }),
    ];
    expect(revalidatedPaths).toEqual([
      ...orderPaths,
      ...orderPaths,
      administrationHref("/[locale]/admin"),
      administrationHref("/[locale]/admin/orders"),
    ]);

    expect(preview.api.orderMovementCalls).toEqual([
      { orderId: installedOrderId, locale: "cs-CZ" },
      { orderId: installedOrderId, locale: "en-US" },
    ]);
    expect(
      preview.api.manualRefundCalls.map(({ settlementId, locale }) => ({
        settlementId,
        locale,
      }))
    ).toEqual([
      { settlementId: installedOrderRefundable.id, locale: "en-US" },
      { settlementId: installedOrderRefundable.id, locale: "en-US" },
      { settlementId: installedUnmatchedRefundable.id, locale: "en-US" },
    ]);
    expect(preview.api.forwardedCookies).toEqual([
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticSessionCookie,
      syntheticSessionCookie,
    ]);
    const adminAccountId = customerAccountIdSchema.make(
      syntheticAdministratorUser.id
    );
    expect(preview.api.grantLookups).toHaveLength(5);
    expect(
      preview.api.grantLookups.every(
        (lookup) =>
          lookup.accountId === adminAccountId && lookup.role === "administrator"
      )
    ).toBe(true);
    expect(
      preview.api.actionLog
        .actions()
        .map(({ operation, changedRecordId, caller, end }) => ({
          operation,
          changedRecordId,
          actorAccountId: caller.actor.accountId,
          channel: caller.channel._tag,
          end,
        }))
    ).toEqual([
      {
        operation: "AdminPayments.recordFioManualRefund",
        changedRecordId: installedOrderRefundable.id,
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        end: { outcome: "succeeded" },
      },
      {
        operation: "AdminPayments.recordFioManualRefund",
        changedRecordId: installedOrderRefundable.id,
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        end: { outcome: "replayed" },
      },
      {
        operation: "AdminPayments.recordFioManualRefund",
        changedRecordId: installedUnmatchedRefundable.id,
        actorAccountId: adminAccountId,
        channel: "AdminUi",
        end: { outcome: "succeeded" },
      },
    ]);
    expect([...preview.api.observedConfigKeys]).toEqual([]);
    // 2 order-movement reads + 3 manual-refund mutations + 5 action-locale
    // preference probes (one per Server Action invocation before validation).
    expect(
      preview.world.envelopes.filter(({ method }) => method === "POST")
    ).toHaveLength(10);
    expect(
      preview.world.envelopes.every(
        (envelope) =>
          envelope.bound && envelope.authorized && envelope.privateRequest
      )
    ).toBe(true);
    expect(connectionCalls).toBe(2);
    expectNoLocalWebsiteTouches();
  });

  test("shares legacy wire compatibility mapping for order movements when optional backend fields are absent", async () => {
    const {
      canRecordRefund: _refundCanRecord,
      orderKind: _refundKind,
      recoveryNeededReview: _refundReview,
      ...legacyRefund
    } = installedPendingRefund;
    const {
      canRecordRefund: _unmatchedCanRecord,
      orderKind: _unmatchedKind,
      recoveryNeededReview: _unmatchedReview,
      ...legacyDiscrepancy
    } = installedUnmatchedTransfer;

    const records = recordsFor(bindingFor(own), bindingFor(sibling));
    const world = bootWorld(own, records);
    const legacyApi = serveLegacyFioOrderMovementsApi(
      recordAdministratorAccess,
      own,
      [
        {
          ...legacyRefund,
          observedAt: installedPendingRefund.observedAt.toString(),
          refundedAt: installedPendingRefund.refundedAt?.toString() ?? null,
        },
        {
          ...legacyDiscrepancy,
          observedAt: installedUnmatchedTransfer.observedAt.toString(),
          refundedAt: null,
        },
      ],
      disposables
    );
    world.provider.answer = legacyApi.answer;
    const { session } = await openBootSession(
      world,
      world.dependencies,
      conflictingAmbientConfig
    );

    const movements = await runInstalledRequest(
      { origin: originOf(own), session },
      () => loadAdministrationFioMovements(installedOrderId),
      { cookie: syntheticSessionCookie }
    );

    expect(movements).toEqual([
      {
        ...installedPendingRefund,
        canRecordRefund: true,
        orderKind: null,
        recoveryNeededReview: false,
      },
      {
        ...installedUnmatchedTransfer,
        canRecordRefund: false,
        orderKind: null,
        recoveryNeededReview: false,
      },
    ]);
    expectNoLocalWebsiteTouches();
  });

  test("words a paired FioRefundUnavailable refusal like the local one without revalidating or updating tags", async () => {
    const preview = await openInstalledRecordsPreview(own, {
      getSession: signedInAdminSession,
      invalidateTags: [syntheticInvalidatedTag],
      listForOrder: () => Effect.succeed([]),
      markManualRefunded: () => Effect.succeed(null),
    });

    const result = await runInstalledRequest(
      preview,
      () =>
        recordFioManualRefund({ settlementId: installedOrderRefundable.id }),
      {
        cookie: syntheticSessionCookie,
        refererPath: `/en-US/admin/orders/${installedOrderId}`,
      }
    );

    expect(result).toEqual({
      serverError: m.administrationFioRefundUnavailable(
        {},
        { locale: "en-US" }
      ),
    });
    expect(updatedTags).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expect(preview.api.actionLog.actions().map(({ end }) => end)).toEqual([
      { outcome: "failed", failure: "FioRefundUnavailable" },
    ]);
    expectNoLocalWebsiteTouches();
  });

  test("redirects anonymous and unverified callers on order reads and refuses them on manual refund without touching backend handlers or local auth", async () => {
    const preview = await openInstalledRecordsPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticOtherSessionCookie
          ? {
              user: { ...syntheticAdministratorUser, emailVerified: false },
            }
          : null,
      listForOrder: () => Effect.succeed([installedPendingRefund]),
      markManualRefunded: () => Effect.succeed(installedOrderRefundable),
    });

    const adminPath = `/en-US/admin/orders/${installedOrderId}`;
    const refundFailed = {
      serverError: m.administrationFioRefundFailed({}, { locale: "en-US" }),
    };

    const cases = [
      { cookie: undefined },
      { cookie: syntheticSessionCookie },
      { cookie: syntheticOtherSessionCookie },
    ] as const;

    for (const { cookie } of cases) {
      const [readOutcome, refundOutcome] = await runInstalledRequest(
        preview,
        async () => [
          await pageOutcome(() =>
            loadAdministrationFioMovements(installedOrderId)
          ),
          await recordFioManualRefund({
            settlementId: installedOrderRefundable.id,
          }),
        ],
        { cookie, adminPath, refererPath: adminPath }
      );

      expect(readOutcome).toEqual({
        kind: "redirect",
        location: `/en-US/auth/sign-in?returnTo=${encodeURIComponent(adminPath)}`,
      });
      expect(refundOutcome).toEqual(refundFailed);
    }

    expect(preview.api.orderMovementCalls).toEqual([]);
    expect(preview.api.manualRefundCalls).toEqual([]);
    expect(preview.api.actionLog.actions()).toEqual([]);
    expect(updatedTags).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalWebsiteTouches();
  });

  test("refuses non-administrators, review accounts, accounts pending deletion, and revoked grants across both paths", async () => {
    let hasGrant = true;
    let isReview = false;
    let deletionRequestedAt: Date | null = null;

    const preview = await openInstalledRecordsPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? {
              user: {
                ...syntheticAdministratorUser,
                deletionRequestedAt,
              },
            }
          : null,
      hasGrant: () => Effect.succeed(hasGrant),
      isReviewAccount: () => Effect.succeed(isReview),
      listForOrder: () => Effect.succeed([installedPendingRefund]),
      markManualRefunded: (_id, refundedAt) =>
        Effect.succeed({
          ...installedOrderRefundable,
          disposition: "refunded",
          refundedAt,
          canRecordRefund: false,
        }),
    });

    const invokeBoth = () =>
      runInstalledRequest(
        preview,
        async () => [
          await pageOutcome(() =>
            loadAdministrationFioMovements(installedOrderId)
          ),
          await recordFioManualRefund({
            settlementId: installedOrderRefundable.id,
          }),
        ],
        {
          cookie: syntheticSessionCookie,
          refererPath: `/en-US/admin/orders/${installedOrderId}`,
        }
      );

    const [okRead, okRefund] = await invokeBoth();
    expect(okRead).toEqual({ kind: "ok", value: [installedPendingRefund] });
    expect(okRefund).toHaveProperty("data");

    const refusedRefund = {
      serverError: m.administrationFioRefundFailed({}, { locale: "en-US" }),
    };

    hasGrant = false;
    expect(await invokeBoth()).toEqual([{ kind: "not-found" }, refusedRefund]);

    hasGrant = true;
    isReview = true;
    expect(await invokeBoth()).toEqual([{ kind: "not-found" }, refusedRefund]);

    isReview = false;
    deletionRequestedAt = new Date();
    expect(await invokeBoth()).toEqual([{ kind: "not-found" }, refusedRefund]);

    expect(preview.api.orderMovementCalls).toHaveLength(1);
    expect(preview.api.manualRefundCalls).toHaveLength(1);
    expect(preview.api.actionLog.actions()).toHaveLength(1);
    expectNoLocalWebsiteTouches();
  });

  test("fails closed on invalid locale, paired auth/audit/storage failures, API unavailability, and closed preview scopes", async () => {
    let failGrant = false;
    let failStorage = false;
    let apiUnavailable = false;

    const preview = await openInstalledRecordsPreview(own, {
      getSession: signedInAdminSession,
      hasGrant: () =>
        failGrant
          ? Effect.fail(syntheticDbError("grant lookup unavailable"))
          : Effect.succeed(true),
      listForOrder: () =>
        failStorage
          ? Effect.fail(syntheticDbError("order movements unavailable"))
          : Effect.succeed([installedPendingRefund]),
      markManualRefunded: (_id, refundedAt) =>
        failStorage
          ? Effect.fail(syntheticDbError("manual refund storage unavailable"))
          : Effect.succeed({
              ...installedOrderRefundable,
              disposition: "refunded",
              refundedAt,
              canRecordRefund: false,
            }),
      unavailable: () => apiUnavailable,
    });

    const genericRefundError = {
      serverError: m.administrationFioRefundFailed({}, { locale: "en-US" }),
    };
    const requestOptions = {
      cookie: syntheticSessionCookie,
      refererPath: `/en-US/admin/orders/${installedOrderId}`,
    };

    requestLocale = "xx-XX";
    expect(
      await runInstalledRequest(
        preview,
        () =>
          pageOutcome(() => loadAdministrationFioMovements(installedOrderId)),
        requestOptions
      )
    ).toEqual({ kind: "not-found" });
    expect(preview.api.orderMovementCalls).toEqual([]);

    requestLocale = "cs-CZ";
    failGrant = true;
    await expectFailedClosed(() =>
      runInstalledRequest(
        preview,
        () => loadAdministrationFioMovements(installedOrderId),
        requestOptions
      )
    );
    expect(
      await runInstalledRequest(
        preview,
        () =>
          recordFioManualRefund({ settlementId: installedOrderRefundable.id }),
        requestOptions
      )
    ).toEqual(genericRefundError);

    failGrant = false;
    preview.api.actionLog.refuse(true);
    expect(
      await runInstalledRequest(
        preview,
        () =>
          recordFioManualRefund({ settlementId: installedOrderRefundable.id }),
        requestOptions
      )
    ).toEqual(genericRefundError);
    expect(preview.api.manualRefundCalls).toEqual([]);
    preview.api.actionLog.refuse(false);

    failStorage = true;
    await expectFailedClosed(() =>
      runInstalledRequest(
        preview,
        () => loadAdministrationFioMovements(installedOrderId),
        requestOptions
      )
    );
    expect(
      await runInstalledRequest(
        preview,
        () =>
          recordFioManualRefund({ settlementId: installedOrderRefundable.id }),
        requestOptions
      )
    ).toEqual(genericRefundError);

    failStorage = false;
    apiUnavailable = true;
    await expectFailedClosed(() =>
      runInstalledRequest(
        preview,
        () => loadAdministrationFioMovements(installedOrderId),
        requestOptions
      )
    );
    expect(
      await runInstalledRequest(
        preview,
        () =>
          recordFioManualRefund({ settlementId: installedOrderRefundable.id }),
        requestOptions
      )
    ).toEqual(genericRefundError);

    apiUnavailable = false;
    let lateRead: Promise<unknown> | undefined;
    let lateRefund: Promise<unknown> | undefined;
    await runInstalledRequest(
      preview,
      async () => {
        await preview.close();
        await expectFailedClosed(() =>
          loadAdministrationFioMovements(installedOrderId)
        );
        expect(
          await recordFioManualRefund({
            settlementId: installedOrderRefundable.id,
          })
        ).toEqual(genericRefundError);

        const release = Promise.withResolvers<void>();
        lateRead = release.promise.then(() =>
          loadAdministrationFioMovements(installedOrderId)
        );
        lateRefund = release.promise.then(() =>
          recordFioManualRefund({ settlementId: installedOrderRefundable.id })
        );
        queueMicrotask(() => release.resolve());
      },
      requestOptions
    );
    await expectFailedClosed(() => lateRead ?? Promise.resolve());
    expect(await lateRefund).toEqual(genericRefundError);

    expect(preview.api.orderMovementCalls).toEqual([
      { orderId: installedOrderId, locale: "cs-CZ" },
    ]);
    expect(preview.api.manualRefundCalls).toHaveLength(1);
    expect(updatedTags).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalWebsiteTouches();
  });

  test("isolates order movement reads, manual refund mutations, and grants across concurrent sibling preview deployments", async () => {
    let siblingGranted = true;
    const bothInScope = makeGate();

    const ownPreview = await openInstalledRecordsPreview(own, {
      getSession: signedInAdminSession,
      hasGrant: () => Effect.succeed(true),
      listForOrder: () => Effect.succeed([installedOrderRefundable]),
      markManualRefunded: (_id, refundedAt) =>
        Effect.succeed({
          ...installedOrderRefundable,
          disposition: "refunded",
          refundedAt,
          canRecordRefund: false,
        }),
    });
    const siblingPreview = await openInstalledRecordsPreview(sibling, {
      getSession: signedInAdminSession,
      hasGrant: () => Effect.succeed(siblingGranted),
      listForOrder: () => Effect.succeed([siblingOrderRefundable]),
      markManualRefunded: (_id, refundedAt) =>
        Effect.succeed({
          ...siblingOrderRefundable,
          disposition: "refunded",
          refundedAt,
          canRecordRefund: false,
        }),
    });

    const [ownResult, siblingResult] = await Promise.all([
      runInstalledRequest(
        ownPreview,
        async () => {
          await bothInScope();
          return {
            movements: await loadAdministrationFioMovements(installedOrderId),
            refund: await recordFioManualRefund({
              settlementId: installedOrderRefundable.id,
            }),
          };
        },
        { cookie: syntheticSessionCookie }
      ),
      runInstalledRequest(
        siblingPreview,
        async () => {
          await bothInScope();
          return {
            movements: await loadAdministrationFioMovements(siblingOrderId),
            refund: await recordFioManualRefund({
              settlementId: siblingOrderRefundable.id,
            }),
          };
        },
        {
          cookie: syntheticSessionCookie,
          adminPath: `/cs-CZ/admin/orders/${siblingOrderId}`,
        }
      ),
    ]);

    expect(ownResult.movements).toEqual([installedOrderRefundable]);
    expect(ownResult.refund).toMatchObject({
      data: { orderId: installedOrderId },
    });
    expect(siblingResult.movements).toEqual([siblingOrderRefundable]);
    expect(siblingResult.refund).toMatchObject({
      data: { orderId: siblingOrderId },
    });
    expect(ownPreview.api.orderMovementCalls).toEqual([
      { orderId: installedOrderId, locale: "cs-CZ" },
    ]);
    expect(siblingPreview.api.orderMovementCalls).toEqual([
      { orderId: siblingOrderId, locale: "cs-CZ" },
    ]);
    expect(
      ownPreview.api.actionLog.actions().map((a) => a.changedRecordId)
    ).toEqual([installedOrderRefundable.id]);
    expect(
      siblingPreview.api.actionLog.actions().map((a) => a.changedRecordId)
    ).toEqual([siblingOrderRefundable.id]);

    siblingGranted = false;
    const [ownAfter, siblingAfterRead, siblingAfterRefund] = await Promise.all([
      runInstalledRequest(
        ownPreview,
        () => loadAdministrationFioMovements(installedOrderId),
        { cookie: syntheticSessionCookie }
      ),
      runInstalledRequest(
        siblingPreview,
        () => pageOutcome(() => loadAdministrationFioMovements(siblingOrderId)),
        {
          cookie: syntheticSessionCookie,
          adminPath: `/cs-CZ/admin/orders/${siblingOrderId}`,
        }
      ),
      runInstalledRequest(
        siblingPreview,
        () =>
          recordFioManualRefund({ settlementId: siblingOrderRefundable.id }),
        {
          cookie: syntheticSessionCookie,
          adminPath: `/cs-CZ/admin/orders/${siblingOrderId}`,
        }
      ),
    ]);

    expect(ownAfter).toEqual([installedOrderRefundable]);
    expect(siblingAfterRead).toEqual({ kind: "not-found" });
    expect(siblingAfterRefund).toHaveProperty("serverError");
    expect(siblingAfterRefund).not.toHaveProperty("data");
    expectNoLocalWebsiteTouches();
  });

  test("preserves ordinary local order movement reads, local manual refunds, and non-admin refusals outside installed preview scope", async () => {
    const orderId = fioPendingRefund.orderId;
    if (!orderId) {
      throw new Error("Expected pending refund fixture to have an orderId");
    }

    const [movements, refund] = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      async () => [
        await loadAdministrationFioMovements(orderId),
        await recordFioManualRefund({ settlementId: fioPendingRefund.id }),
      ]
    );

    expect(movements).toEqual([fioPendingRefund]);
    expect(refund).toEqual({
      data: {
        orderId,
        refundedAt: requireValue(localRefundRow.refundedAt).toString(),
      },
    });
    expect(localListForOrderCalls).toEqual([orderId]);
    expect(localManualRefundCalls).toEqual([fioPendingRefund.id]);
    expect(localAccess.reads()).toBe(2);
    expect(localAccess.recordedActions().map(({ end }) => end)).toEqual([
      { outcome: "succeeded" },
    ]);

    localAccess.set("not-administrator");
    const [refusedRead, refusedRefund] = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      async () => [
        await pageOutcome(() => loadAdministrationFioMovements(orderId)),
        await recordFioManualRefund({ settlementId: fioPendingRefund.id }),
      ]
    );
    expect(refusedRead).toEqual({ kind: "not-found" });
    expect(refusedRefund).toHaveProperty("serverError");
    expect(refusedRefund).not.toHaveProperty("data");
    expect(localListForOrderCalls).toEqual([orderId]);
    expect(localManualRefundCalls).toEqual([fioPendingRefund.id]);
  });
});
