import "@/shared/testing/workspace-test-env";

import { afterEach, beforeEach, describe, expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { AdminPaymentsRpcHandlersOver } from "@deskohub/workspace-backend/features/administration/admin-payments-rpc-handlers";
import { PaymentAdministrationService } from "@deskohub/workspace-backend/features/administration/payment-administration.service";
import { FioPaymentSettlementRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/fio-payment-settlement.repository";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { inMemoryAdministrationActionLog } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AdminPaymentsRpcs,
  Caller,
  type FioStaffSettlement as FioStaffSettlementWire,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Cause, Effect, Layer, Logger, Option } from "effect";
import { type Rpc, type RpcGroup, RpcServer } from "effect/rpc";
import {
  type CustomerAccountSession,
  CustomerAuthentication,
} from "@/features/account/backend/customer-authentication.service";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { AdministrationActionLog } from "@/features/admin-cli/administration-action-log.service";
import {
  administrationHeaders,
  administrationPreviewFixtures,
  serveAdministrationApi,
} from "@/features/administration/installed-administration.test-utils";
import { AccountRoleGrants } from "@/features/administrators/backend/account-role-grants.service";
import type { FioStaffSettlement } from "@/features/checkout/backend/repositories/fio-payment-settlement.repository";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { originOf } from "@/shared/rpc/preview-cache-receiver.test-utils";
import {
  bootWorld,
  recordsFor,
} from "@/shared/rpc/preview-frontend-bootstrap.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { conflictingAmbientConfig } from "@/shared/rpc/preview-frontend-request.test-utils";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { bindingFor } from "@/shared/rpc/preview-frontend-startup.test-utils";
import { pageOutcome } from "@/shared/testing/page-outcome.test-utils";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";
import { fioDiscrepancy, fioPendingRefund } from "./fio-settlement.fixtures";
import type { FioStaffQueue } from "./fio-settlement-transport.server";
import {
  type InstalledPaymentsApiOptions,
  installedPendingRefund,
  installedUnmatchedTransfer,
  makeSyntheticSettlementPage,
  type RecordedQueueCall,
  siblingPendingRefund,
  syntheticAdministratorUser,
  syntheticNoisyCookies,
  syntheticOtherSessionCookie,
  syntheticSessionCookie,
} from "./installed-settlement-queue.test-utils";

const localSession: CustomerAccountSession = {
  accountId: customerAccountIdSchema.make(crypto.randomUUID()),
  email: reservationCustomerEmailSchema.make(
    testEmailAddress("local-settlement-queue-admin")
  ),
  deletionRequested: false,
  ...testSessionProfile,
};

let localSignedIn = true;
let localGranted = true;
let localSessionChecks = 0;
let localGrantChecks = 0;
let connectionCalls = 0;
let requestLocale = "cs-CZ";

const localListForStaffCalls: Array<{
  readonly kind: FioStaffQueue;
  readonly beforeId?: string;
}> = [];
const localListForOrderCalls: string[] = [];
const localManualRefundCalls: string[] = [];
const localActionLog = inMemoryAdministrationActionLog();
AdministrationActionLog.Live = localActionLog.layer;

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
mock.module("@/features/i18n/server/revalidate-localized-path", () => ({
  revalidateLocalizedPath: () => undefined,
}));

mock.module(
  "@/features/administrators/server/administrator-access-layer.server",
  () => ({
    administratorAccessLayer: Layer.mergeAll(
      Layer.succeed(CustomerAuthentication, {
        currentUser: Effect.sync(() => {
          localSessionChecks += 1;
          return localSignedIn ? localSession : null;
        }),
      }),
      Layer.mock(AccountRoleGrants)({
        has: () =>
          Effect.sync(() => {
            localGrantChecks += 1;
            return localGranted;
          }),
      })
    ),
  })
);

const settlementRepositoryModule = await import(
  "@deskohub/workspace-backend/features/checkout/backend/repositories/fio-payment-settlement.repository"
);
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
          listForStaff: (input: {
            readonly kind: FioStaffQueue;
            readonly beforeId?: string;
          }) =>
            Effect.sync((): FioStaffSettlement[] => {
              localListForStaffCalls.push(input);
              return input.kind === "unmatched"
                ? [fioDiscrepancy]
                : [fioPendingRefund];
            }),
          listForOrder: (orderId: string) =>
            Effect.sync((): FioStaffSettlement[] => {
              localListForOrderCalls.push(orderId);
              return [fioPendingRefund];
            }),
          markManualRefunded: (id: string) =>
            Effect.sync(() => {
              localManualRefundCalls.push(id);
              return null;
            }),
        }),
      }
    ),
  })
);

const { loadAdministrationFioMovements, loadAdministrationFioQueue } =
  await import("./fio-settlement-page-data.server");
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

const paymentApi = (
  expected: PreviewProofTarget,
  disposables: (() => Promise<void>)[],
  handlers: Layer.Layer<Rpc.ToHandler<RpcGroup.Rpcs<typeof AdminPaymentsRpcs>>>,
  access: ReturnType<typeof recordAdministratorAccess>
) =>
  serveAdministrationApi(expected, disposables, (path) =>
    RpcServer.layerHttp({
      group: AdminPaymentsRpcs,
      path,
      protocol: "http",
      disableFatalDefects: true,
    }).pipe(
      Layer.provide(
        Layer.mergeAll(
          handlers,
          access.layer,
          WorkspaceRpcSerialization,
          Logger.layer([])
        )
      )
    )
  );
const serveInstalledPaymentsApi = (
  expected: PreviewProofTarget,
  options: InstalledPaymentsApiOptions,
  disposables: (() => Promise<void>)[]
) => {
  const access = recordAdministratorAccess(options);
  const queueCalls: RecordedQueueCall[] = [];
  const repositoryLayer = Layer.mock(FioPaymentSettlementRepository)({
    listForStaff: (input) =>
      Effect.gen(function* () {
        const caller = yield* Effect.serviceOption(Caller);
        queueCalls.push({
          kind: input.kind,
          ...(input.beforeId && { beforeId: input.beforeId }),
          locale: Option.isSome(caller) ? caller.value.locale : undefined,
        });
        return yield* options.listForStaff(input);
      }),
    listForOrder: () => Effect.die("listForOrder is not enabled in preview"),
    markManualRefunded: () =>
      Effect.die("markManualRefunded is not enabled in preview"),
  });

  const handlers = AdminPaymentsRpcHandlersOver.pipe(
    Layer.provide(
      Layer.merge(repositoryLayer, Layer.mock(PaymentAdministrationService)({}))
    )
  );
  const { forwardedCookies, grantLookups, actionLog } = access;
  return {
    forwardedCookies,
    grantLookups,
    actionLog,
    queueCalls,
    answer: paymentApi(expected, disposables, handlers, access),
  };
};
const serveLegacyFioQueueApi = (
  expected: PreviewProofTarget,
  wireRows: readonly (typeof FioStaffSettlementWire.Type)[],
  disposables: (() => Promise<void>)[]
) => {
  const legacyHandlers = AdminPaymentsRpcs.toLayer(
    AdminPaymentsRpcs.of({
      "AdminPayments.listOrders": () => Effect.die("unused"),
      "AdminPayments.loadOrder": () => Effect.die("unused"),
      "AdminPayments.listOperations": () => Effect.die("unused"),
      "AdminPayments.loadOperation": () => Effect.die("unused"),
      "AdminPayments.listFioOrderMovements": () => Effect.die("unused"),
      "AdminPayments.listFioSettlementQueue": () => Effect.succeed(wireRows),
      "AdminPayments.recordFioManualRefund": () => Effect.die("unused"),
    })
  );

  const access = recordAdministratorAccess({
    getSession: async (headers) =>
      headers.get("cookie") === syntheticSessionCookie
        ? { user: syntheticAdministratorUser }
        : null,
  });
  return { answer: paymentApi(expected, disposables, legacyHandlers, access) };
};
const openInstalledPaymentsPreview = (
  target: PreviewProofTarget,
  options: InstalledPaymentsApiOptions
) =>
  openAdministrationPreview(
    target,
    serveInstalledPaymentsApi(target, options, disposables)
  );
const runInstalledQueueRequest = <A>(
  preview: Pick<
    Awaited<ReturnType<typeof openInstalledPaymentsPreview>>,
    "origin" | "session"
  >,
  run: () => Promise<A>,
  options: {
    readonly cookie?: string;
    readonly adminPath?: string;
  } = {}
) => {
  const adminPath = options.adminPath ?? "/cs-CZ/admin/orders";
  const headers = new Headers({
    "x-deskohub-administration-path": adminPath,
    ...(options.cookie !== undefined && { cookie: options.cookie }),
  });
  return withPreviewFrontendSession(
    preview.session,
    new Request(`${preview.origin}${adminPath}`),
    () => requestHeaders.run(headers, run)
  );
};

const expectNoLocalWebsiteTouches = () => {
  expect(localSessionChecks).toBe(0);
  expect(localGrantChecks).toBe(0);
  expect(localListForStaffCalls).toEqual([]);
  expect(localListForOrderCalls).toEqual([]);
  expect(localManualRefundCalls).toEqual([]);
  expect(localActionLog.actions()).toEqual([]);
};

const expectNoAuthValuesInLogs = () => {
  const serialized = JSON.stringify(workspaceLogs.records());
  expect(serialized).not.toContain(syntheticSessionCookie);
  expect(serialized).not.toContain(syntheticOtherSessionCookie);
  expect(serialized).not.toContain(syntheticAdministratorUser.email);
  expect(serialized).not.toContain(syntheticAdministratorUser.id);
  expect(serialized).not.toContain(syntheticAdministratorUser.name);
};

beforeEach(() => {
  localSignedIn = true;
  localGranted = true;
  localSessionChecks = 0;
  localGrantChecks = 0;
  connectionCalls = 0;
  requestLocale = "cs-CZ";
  localListForStaffCalls.length = 0;
  localListForOrderCalls.length = 0;
  localManualRefundCalls.length = 0;
  localActionLog.reset();
});

afterEach(() => {
  expectNoAuthValuesInLogs();
  workspaceLogs.reset();
});

describe("installed dashboard stored settlement queue", () => {
  test("reads synthetic stored refund_required and unmatched queues from the paired API without local auth or DB", async () => {
    localSignedIn = false;
    localGranted = false;

    const preview = await openInstalledPaymentsPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdministratorUser }
          : null,
      listForStaff: ({ kind }) =>
        Effect.succeed(
          kind === "refund_required"
            ? [installedPendingRefund]
            : [installedUnmatchedTransfer]
        ),
    });

    const [refunds, unmatched] = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      () =>
        runInstalledQueueRequest(
          preview,
          async () => {
            const first = await loadAdministrationFioQueue(
              "refund_required",
              undefined
            );
            requestLocale = "en-US";
            const second = await loadAdministrationFioQueue(
              "unmatched",
              undefined
            );
            return [first, second] as const;
          },
          { cookie: syntheticNoisyCookies }
        )
    );

    expect(refunds).toEqual({
      movements: [installedPendingRefund],
      beforeId: undefined,
      nextCursor: undefined,
    });
    expect(refunds.movements[0]?.observedAt).toBeInstanceOf(Temporal.Instant);
    expect(refunds.movements[0]?.refundedAt).toBeInstanceOf(Temporal.Instant);

    expect(unmatched).toEqual({
      movements: [installedUnmatchedTransfer],
      beforeId: undefined,
      nextCursor: undefined,
    });
    expect(unmatched.movements[0]?.observedAt).toBeInstanceOf(Temporal.Instant);
    expect(unmatched.movements[0]?.refundedAt).toBeNull();

    expect(preview.api.forwardedCookies).toEqual([
      syntheticSessionCookie,
      syntheticSessionCookie,
    ]);
    expect(preview.api.queueCalls).toEqual([
      { kind: "refund_required", locale: "cs-CZ" },
      { kind: "unmatched", locale: "en-US" },
    ]);
    expect(preview.api.grantLookups).toEqual([
      {
        accountId: customerAccountIdSchema.make(syntheticAdministratorUser.id),
        role: "administrator",
      },
      {
        accountId: customerAccountIdSchema.make(syntheticAdministratorUser.id),
        role: "administrator",
      },
    ]);
    expect(preview.api.actionLog.actions()).toEqual([]);
    expect(
      preview.world.envelopes.filter(({ method }) => method === "POST")
    ).toHaveLength(2);
    expect(
      preview.world.envelopes.every(
        (envelope) =>
          envelope.bound && envelope.authorized && envelope.privateRequest
      )
    ).toBe(true);

    expect(connectionCalls).toBe(2);
    expectNoLocalWebsiteTouches();
  });

  test("validates cursors, ignores malformed cursors, and derives nextCursor only on a full 100-row page", async () => {
    const fullPage = makeSyntheticSettlementPage(100, "refund_required");
    const shortPage = makeSyntheticSettlementPage(99, "unmatched");

    const preview = await openInstalledPaymentsPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdministratorUser }
          : null,
      listForStaff: ({ kind }) =>
        Effect.succeed(kind === "refund_required" ? fullPage : shortPage),
    });

    const [malformed, full, short] = await runInstalledQueueRequest(
      preview,
      async () => [
        await loadAdministrationFioQueue("unmatched", "not-a-uuid"),
        await loadAdministrationFioQueue(
          "refund_required",
          installedPendingRefund.id
        ),
        await loadAdministrationFioQueue(
          "unmatched",
          installedUnmatchedTransfer.id
        ),
      ],
      { cookie: syntheticSessionCookie }
    );

    expect(malformed.beforeId).toBeUndefined();
    expect(malformed.nextCursor).toBeUndefined();
    expect(full.beforeId).toBe(installedPendingRefund.id);
    expect(full.nextCursor).toBe(fullPage.at(-1)?.id);
    expect(short.beforeId).toBe(installedUnmatchedTransfer.id);
    expect(short.nextCursor).toBeUndefined();

    expect(preview.api.queueCalls).toEqual([
      { kind: "unmatched", locale: "cs-CZ" },
      {
        kind: "refund_required",
        beforeId: installedPendingRefund.id,
        locale: "cs-CZ",
      },
      {
        kind: "unmatched",
        beforeId: installedUnmatchedTransfer.id,
        locale: "cs-CZ",
      },
    ]);
    expectNoLocalWebsiteTouches();
  });

  test("shares legacy wire compatibility mapping when optional backend fields are absent", async () => {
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
    const legacyApi = serveLegacyFioQueueApi(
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

    const page = await runInstalledQueueRequest(
      { origin: originOf(own), session },
      () => loadAdministrationFioQueue("refund_required", undefined),
      { cookie: syntheticSessionCookie }
    );

    expect(page.movements).toEqual([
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

  test("redirects signed-out and unverified callers to sign-in without falling back to local admin auth", async () => {
    const preview = await openInstalledPaymentsPreview(own, {
      getSession: async (headers) => {
        if (headers.get("cookie") === syntheticOtherSessionCookie) {
          return {
            user: { ...syntheticAdministratorUser, emailVerified: false },
          };
        }
        return null;
      },
      listForStaff: () => Effect.succeed([installedPendingRefund]),
    });

    const signedOutNoCookie = await runInstalledQueueRequest(
      preview,
      () =>
        pageOutcome(() => loadAdministrationFioQueue("unmatched", undefined)),
      { adminPath: "/cs-CZ/admin/orders?fio=unmatched" }
    );
    const signedOutRejectedCookie = await runInstalledQueueRequest(
      preview,
      () =>
        pageOutcome(() =>
          loadAdministrationFioQueue("refund_required", undefined)
        ),
      {
        cookie: syntheticSessionCookie,
        adminPath: "/en-US/admin/orders?fio=refund_required",
      }
    );
    const unverifiedEmail = await runInstalledQueueRequest(
      preview,
      () =>
        pageOutcome(() =>
          loadAdministrationFioQueue("refund_required", undefined)
        ),
      {
        cookie: syntheticOtherSessionCookie,
        adminPath: "/cs-CZ/admin/orders?fio=refund_required",
      }
    );

    expect(signedOutNoCookie).toEqual({
      kind: "redirect",
      location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin/orders?fio=unmatched")}`,
    });
    expect(signedOutRejectedCookie).toEqual({
      kind: "redirect",
      location: `/en-US/auth/sign-in?returnTo=${encodeURIComponent("/en-US/admin/orders?fio=refund_required")}`,
    });
    expect(unverifiedEmail).toEqual({
      kind: "redirect",
      location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin/orders?fio=refund_required")}`,
    });

    expect(preview.api.queueCalls).toEqual([]);
    expectNoLocalWebsiteTouches();
  });

  test("refuses non-administrators, review accounts, accounts pending deletion, and revoked grants with 404", async () => {
    let hasGrant = true;
    let isReview = false;
    let deletionRequestedAt: Date | null = null;

    const preview = await openInstalledPaymentsPreview(own, {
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
      listForStaff: () => Effect.succeed([installedPendingRefund]),
    });

    const load = () =>
      runInstalledQueueRequest(
        preview,
        () =>
          pageOutcome(() =>
            loadAdministrationFioQueue("refund_required", undefined)
          ),
        { cookie: syntheticSessionCookie }
      );

    expect(await load()).toEqual({
      kind: "ok",
      value: {
        movements: [installedPendingRefund],
        beforeId: undefined,
        nextCursor: undefined,
      },
    });

    hasGrant = false;
    expect(await load()).toEqual({ kind: "not-found" });

    hasGrant = true;
    isReview = true;
    expect(await load()).toEqual({ kind: "not-found" });

    isReview = false;
    deletionRequestedAt = new Date();
    expect(await load()).toEqual({ kind: "not-found" });

    expect(preview.api.queueCalls).toHaveLength(1);
    expectNoLocalWebsiteTouches();
  });

  test("fails closed on paired auth unavailability, paired storage errors, invalid locale, and closed preview scopes", async () => {
    let failGrant = false;
    let failStorage = false;

    const preview = await openInstalledPaymentsPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdministratorUser }
          : null,
      hasGrant: () =>
        failGrant
          ? Effect.fail(syntheticDbError("grant lookup unavailable"))
          : Effect.succeed(true),
      listForStaff: () =>
        failStorage
          ? Effect.fail(syntheticDbError("settlement ledger unavailable"))
          : Effect.succeed([installedPendingRefund]),
    });

    requestLocale = "xx-XX";
    expect(
      await runInstalledQueueRequest(
        preview,
        () =>
          pageOutcome(() =>
            loadAdministrationFioQueue("refund_required", undefined)
          ),
        { cookie: syntheticSessionCookie }
      )
    ).toEqual({ kind: "not-found" });
    expect(preview.api.queueCalls).toEqual([]);

    requestLocale = "cs-CZ";
    failGrant = true;
    await expect(
      runInstalledQueueRequest(
        preview,
        () => loadAdministrationFioQueue("refund_required", undefined),
        { cookie: syntheticSessionCookie }
      )
    ).rejects.toBeDefined();

    failGrant = false;
    failStorage = true;
    await expect(
      runInstalledQueueRequest(
        preview,
        () => loadAdministrationFioQueue("refund_required", undefined),
        { cookie: syntheticSessionCookie }
      )
    ).rejects.toBeDefined();

    failStorage = false;
    let lateRead: Promise<unknown> | undefined;
    await runInstalledQueueRequest(
      preview,
      async () => {
        await preview.close();
        await expect(
          loadAdministrationFioQueue("refund_required", undefined)
        ).rejects.toBeDefined();

        const release = Promise.withResolvers<void>();
        lateRead = release.promise.then(() =>
          loadAdministrationFioQueue("unmatched", undefined)
        );
        queueMicrotask(() => release.resolve());
      },
      { cookie: syntheticSessionCookie }
    );
    await expect(lateRead).rejects.toBeDefined();

    // Only the storage-failure call reached listForStaff; closed scope never called the API.
    expect(preview.api.queueCalls).toEqual([
      { kind: "refund_required", locale: "cs-CZ" },
    ]);
    expectNoLocalWebsiteTouches();
  });

  test("isolates stored settlement queues and grants across concurrent installed preview deployments", async () => {
    const ownPreview = await openInstalledPaymentsPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdministratorUser }
          : null,
      hasGrant: () => Effect.succeed(true),
      listForStaff: () => Effect.succeed([installedPendingRefund]),
    });
    const siblingPreview = await openInstalledPaymentsPreview(sibling, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdministratorUser }
          : null,
      hasGrant: () => Effect.succeed(true),
      listForStaff: () => Effect.succeed([siblingPendingRefund]),
    });

    const [ownPage, siblingPage] = await Promise.all([
      runInstalledQueueRequest(
        ownPreview,
        () => loadAdministrationFioQueue("refund_required", undefined),
        { cookie: syntheticSessionCookie }
      ),
      runInstalledQueueRequest(
        siblingPreview,
        () => loadAdministrationFioQueue("refund_required", undefined),
        { cookie: syntheticSessionCookie }
      ),
    ]);

    expect(ownPage.movements).toEqual([installedPendingRefund]);
    expect(siblingPage.movements).toEqual([siblingPendingRefund]);
    expect(ownPreview.api.queueCalls).toHaveLength(1);
    expect(siblingPreview.api.queueCalls).toHaveLength(1);
    expectNoLocalWebsiteTouches();
  });

  test("keeps order movement reads and manual refund actions refused when unauthorized or failing on the paired API", async () => {
    let hasGrant = false;
    const preview = await openInstalledPaymentsPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === syntheticSessionCookie
          ? { user: syntheticAdministratorUser }
          : null,
      hasGrant: () => Effect.succeed(hasGrant),
      listForStaff: () => Effect.succeed([installedPendingRefund]),
    });

    const orderId = installedPendingRefund.orderId;
    if (!orderId) {
      throw new Error("Expected synthetic refund fixture to have an orderId");
    }

    const [unauthorizedMovements, unauthorizedRefund] =
      await runInstalledQueueRequest(
        preview,
        async () => [
          await pageOutcome(() => loadAdministrationFioMovements(orderId)),
          await recordFioManualRefund({
            settlementId: installedPendingRefund.id,
          }),
        ],
        { cookie: syntheticSessionCookie }
      );

    expect(unauthorizedMovements).toEqual({ kind: "not-found" });
    expect(unauthorizedRefund).toHaveProperty("serverError");
    expect(unauthorizedRefund).not.toHaveProperty("data");
    expect(preview.api.queueCalls).toEqual([]);
    expect(preview.api.actionLog.actions()).toEqual([]);

    hasGrant = true;
    await expect(
      runInstalledQueueRequest(
        preview,
        () => loadAdministrationFioMovements(orderId),
        { cookie: syntheticSessionCookie }
      )
    ).rejects.toBeDefined();
    const unavailableRefund = await runInstalledQueueRequest(
      preview,
      () =>
        recordFioManualRefund({
          settlementId: installedPendingRefund.id,
        }),
      { cookie: syntheticSessionCookie }
    );
    expect(unavailableRefund).toHaveProperty("serverError");
    expect(unavailableRefund).not.toHaveProperty("data");
    expect(preview.api.queueCalls).toEqual([]);
    expectNoLocalWebsiteTouches();
  });

  test("preserves ordinary local queue reads and local non-admin refusals outside installed preview scope", async () => {
    const localPage = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      () => loadAdministrationFioQueue("unmatched", "invalid-cursor")
    );
    expect(localPage).toEqual({
      movements: [fioDiscrepancy],
      beforeId: undefined,
      nextCursor: undefined,
    });
    expect(localListForStaffCalls).toEqual([{ kind: "unmatched" }]);
    expect(localSessionChecks).toBe(1);
    expect(localGrantChecks).toBe(1);

    const localPaged = await withAmbientEnv(
      { WORKSPACE_ADMIN_TRANSPORT: "local" },
      () => loadAdministrationFioQueue("refund_required", fioPendingRefund.id)
    );
    expect(localPaged).toEqual({
      movements: [fioPendingRefund],
      beforeId: fioPendingRefund.id,
      nextCursor: undefined,
    });
    expect(localListForStaffCalls).toEqual([
      { kind: "unmatched" },
      { kind: "refund_required", beforeId: fioPendingRefund.id },
    ]);

    localGranted = false;
    expect(
      await pageOutcome(() =>
        withAmbientEnv({ WORKSPACE_ADMIN_TRANSPORT: "local" }, () =>
          loadAdministrationFioQueue("unmatched", undefined)
        )
      )
    ).toEqual({ kind: "not-found" });
  });
});
