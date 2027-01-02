import "@/shared/polyfills/temporal";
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
import { NexiOperationIdSchema, NexiOrderIdSchema } from "@deskohub/nexi";
import { AdminPaymentsRpcHandlersOver } from "@deskohub/workspace-backend/features/administration/admin-payments-rpc-handlers";
import { PaymentAdministrationService } from "@deskohub/workspace-backend/features/administration/payment-administration.service";
import { FioPaymentSettlementRepository } from "@deskohub/workspace-backend/features/checkout/backend/repositories/fio-payment-settlement.repository";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { WorkspaceRpcSerialization } from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Schema } from "effect";
import { Rpc, RpcGroup, RpcServer } from "effect/rpc";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import type { Locale } from "@/features/i18n";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";
import {
  administrationHeaders,
  administrationPreviewFixtures,
  serveAdministrationApi,
} from "./installed-administration.test-utils";
import {
  installedPayments,
  type PaymentsApiOptions,
} from "./installed-payments.test-utils";
import { monitorWebsiteProviders } from "./website-providers.test-utils";

const {
  localOnlyOperationDetail,
  localOnlyOrder,
  noisyCookies,
  operationId,
  operator,
  orderId,
  otherSessionCookie,
  outcomeOf,
  serveMalformedPaymentsApi,
  servePaymentsApi,
  sessionCookie,
} = installedPayments({
  NexiOperationIdSchema,
  NexiOrderIdSchema,
  AdminPaymentsRpcHandlersOver,
  PaymentAdministrationService,
  FioPaymentSettlementRepository,
  recordAdministratorAccess,
});

let routeLocale: Locale = "cs-CZ";
let connectionCalls = 0;
let localBuilds = 0;
const requestHeaders = administrationHeaders("/cs-CZ/admin/orders");
const localAccess = mockAdministratorAccess("installed-payments-local");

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
  locale: () => Promise.resolve(routeLocale),
}));

const expectNoWebsiteProviders = await monitorWebsiteProviders();

const { AdministrationService } = await import("./administration.service");
const originalAdministrationLive = AdministrationService.Live;
AdministrationService.Live = Layer.unwrap(
  Effect.sync(() => {
    localBuilds += 1;
    return Layer.mock(AdministrationService)({
      listOrders: () =>
        Effect.succeed({
          items: [localOnlyOrder(orderId, 11_000)],
          providerAvailable: false,
          truncated: false,
        }),
      loadOrder: (id) => Effect.succeed(localOnlyOrder(id, 11_000)),
      listOperations: () =>
        Effect.succeed({
          items: [],
          providerAvailable: false,
          truncated: false,
        }),
      loadOperation: (id) => Effect.succeed(localOnlyOperationDetail(id)),
    });
  })
);

const {
  loadAdministrationOperation,
  loadAdministrationOperationsPage,
  loadAdministrationOrder,
  loadAdministrationOrdersPage,
} = await import("./page-data.server");

const workspaceLogs = captureWorkspaceLogs();
const { disposables, openAdministrationPreview } =
  administrationPreviewFixtures();

const openPaymentsPreview = (
  target: PreviewProofTarget = own,
  options: PaymentsApiOptions = {}
) =>
  openAdministrationPreview(
    target,
    servePaymentsApi(target, disposables, options)
  );

type Preview = Pick<
  Awaited<ReturnType<typeof openPaymentsPreview>>,
  "origin" | "session"
>;

const requestInstalled = <A>(
  preview: Preview,
  run: () => Promise<A>,
  {
    cookie = noisyCookies,
    path = "/cs-CZ/admin/orders",
  }: { readonly cookie?: string | null; readonly path?: string } = {}
) =>
  withAmbientEnv({ WORKSPACE_ADMIN_TRANSPORT: "local" }, () =>
    withPreviewFrontendSession(
      preview.session,
      new Request(`${preview.origin}${path}`),
      () =>
        requestHeaders.run(
          new Headers({
            referer: `${preview.origin}${path}`,
            "x-deskohub-administration-path": path,
            ...(cookie !== null && { cookie }),
          }),
          run
        )
    )
  );

const loadOrdersList = (searchParams: Record<string, string> = {}) => {
  const page = loadAdministrationOrdersPage(Promise.resolve(searchParams));
  return Promise.all([page.range, page.result]);
};

const loadOperationsList = (searchParams: Record<string, string> = {}) => {
  const page = loadAdministrationOperationsPage(Promise.resolve(searchParams));
  return Promise.all([page.criteria, page.result]);
};

const readLoaders = [
  () => loadOrdersList({ from: "2026-08-01", to: "2026-08-12" }),
  () => loadAdministrationOrder(orderId),
  () => loadOperationsList({ from: "2026-08-01", to: "2026-08-12" }),
  () => loadAdministrationOperation(operationId),
];

const allReadOutcomes = async () => {
  const outcomes = [];
  for (const load of readLoaders) outcomes.push(await outcomeOf<unknown>(load));
  return outcomes;
};

const expectNoLocalEffects = () => {
  expect(localAccess.reads()).toBe(0);
  expect(localAccess.recordedActions()).toEqual([]);
  expect(localBuilds).toBe(0);
  expectNoWebsiteProviders();
};

const unhandled: unknown[] = [];
const recordUnhandled: NodeJS.UnhandledRejectionListener = (reason) => {
  unhandled.push(reason);
};

beforeEach(() => {
  process.on("unhandledRejection", recordUnhandled);
  unhandled.length = 0;
  routeLocale = "cs-CZ";
  connectionCalls = 0;
  localBuilds = 0;
  localAccess.reset();
});

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  process.off("unhandledRejection", recordUnhandled);
  expect(unhandled).toEqual([]);
  const logs = JSON.stringify(workspaceLogs.records());
  expect(logs).not.toContain(sessionCookie);
  expect(logs).not.toContain(otherSessionCookie);
  expect(logs).not.toContain(operator.email);
  workspaceLogs.reset();
});

afterAll(() => {
  AdministrationService.Live = originalAdministrationLive;
});

describe("installed administration orders and operations pages", () => {
  test("reads orders and operations lists and details from the paired API without local services or provider access", async () => {
    const preview = await openPaymentsPreview();

    const [orders, order, operations, operation] = await requestInstalled(
      preview,
      () =>
        Promise.all([
          loadOrdersList({ from: "2026-08-01", to: "2026-08-12" }),
          loadAdministrationOrder(orderId),
          loadOperationsList({
            from: "2026-08-01",
            to: "2026-08-12",
            channel: "ECOMMERCE",
            operationType: "AUTHORIZATION",
          }),
          loadAdministrationOperation(operationId),
        ])
    );

    expect(orders[0]).toMatchObject({ from: "2026-08-01", to: "2026-08-12" });
    expect(orders[1]).toEqual({
      items: [localOnlyOrder(orderId, 75_000)],
      providerAvailable: false,
      truncated: false,
    });
    expect(order).toEqual(localOnlyOrder(orderId, 75_000));
    expect(operations[0]).toMatchObject({
      from: "2026-08-01",
      to: "2026-08-12",
      channel: "ECOMMERCE",
      operationType: "AUTHORIZATION",
    });
    expect(operations[1]).toEqual({
      items: [],
      providerAvailable: false,
      truncated: false,
    });
    expect(operation).toEqual(localOnlyOperationDetail(operationId));

    expect(preview.api.calls).toHaveLength(4);
    expect(preview.api.calls).toContainEqual({
      operation: "listOrders",
      input: {
        fromTime: orders[0].fromTime,
        toTime: orders[0].toTime,
        maxRecords: 50,
      },
      locale: "cs-CZ",
    });
    expect(preview.api.calls).toContainEqual({
      operation: "loadOrder",
      input: orderId,
      locale: "cs-CZ",
    });
    expect(preview.api.calls).toContainEqual({
      operation: "listOperations",
      input: {
        fromTime: operations[0].fromTime,
        toTime: operations[0].toTime,
        maxRecords: 100,
        channel: "ECOMMERCE",
        operationType: "AUTHORIZATION",
      },
      locale: "cs-CZ",
    });
    expect(preview.api.calls).toContainEqual({
      operation: "loadOperation",
      input: operationId,
      locale: "cs-CZ",
    });
    expect(new Set(preview.api.forwardedCookies)).toEqual(
      new Set([sessionCookie])
    );
    expect(preview.api.grantLookups).toHaveLength(4);
    expect(preview.api.actionLog.actions()).toEqual([]);
    expect(connectionCalls).toBe(4);
    expectNoLocalEffects();
  });

  test("waits for connection before resolving default date ranges and rejects empty route IDs with 404", async () => {
    const preview = await openPaymentsPreview();
    const originalNow = Temporal.Now.instant;
    const connectionAtNowRead: number[] = [];
    Temporal.Now.instant = () => {
      connectionAtNowRead.push(connectionCalls);
      return Temporal.Instant.from("2026-08-12T10:00:00Z");
    };

    try {
      const [orders, operations, emptyOrder, emptyOperation] =
        await requestInstalled(preview, async () => [
          await loadOrdersList({}),
          await loadOperationsList({}),
          await outcomeOf(() => loadAdministrationOrder("")),
          await outcomeOf(() => loadAdministrationOperation("")),
        ]);

      expect(orders[0].to).toBe("2026-08-12");
      expect(operations[0].to).toBe("2026-08-12");
      expect(connectionAtNowRead.every((count) => count >= 1)).toBe(true);
      expect(emptyOrder).toEqual({ kind: "not-found" });
      expect(emptyOperation).toEqual({ kind: "not-found" });
    } finally {
      Temporal.Now.instant = originalNow;
    }

    expect(preview.api.calls).toHaveLength(2);
    expectNoLocalEffects();
  });

  test("redirects signed-out and unverified callers across all loaders and single-projection list reads", async () => {
    const preview = await openPaymentsPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === otherSessionCookie
          ? { user: { ...operator, emailVerified: false } }
          : null,
    });
    const path = "/cs-CZ/admin/orders";
    const expectedRedirect = {
      kind: "redirect" as const,
      location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent(path)}`,
    };

    for (const cookie of [null, otherSessionCookie]) {
      for (const outcome of await requestInstalled(preview, allReadOutcomes, {
        cookie,
        path,
      })) {
        expect(outcome).toEqual(expectedRedirect);
      }
    }

    for (const projection of ["range", "result"] as const) {
      expect(
        await requestInstalled(
          preview,
          () =>
            outcomeOf<unknown>(
              () =>
                loadAdministrationOrdersPage(Promise.resolve({}))[projection]
            ),
          { cookie: null, path }
        )
      ).toEqual(expectedRedirect);
    }
    for (const projection of ["criteria", "result"] as const) {
      expect(
        await requestInstalled(
          preview,
          () =>
            outcomeOf<unknown>(
              () =>
                loadAdministrationOperationsPage(Promise.resolve({}))[
                  projection
                ]
            ),
          { cookie: null, path }
        )
      ).toEqual(expectedRedirect);
    }

    expect(preview.api.calls).toEqual([]);
    expectNoLocalEffects();
  });

  test("refuses non-administrators, revoked grants, review accounts and pending-deletion accounts with 404", async () => {
    let granted = true;
    let review = false;
    let deletionRequestedAt: Date | null = null;
    const preview = await openPaymentsPreview(own, {
      getSession: async () => ({ user: { ...operator, deletionRequestedAt } }),
      hasGrant: () => Effect.sync(() => granted),
      isReviewAccount: () => Effect.sync(() => review),
    });

    const expectNotFound = async () => {
      preview.api.calls.length = 0;
      for (const outcome of await requestInstalled(preview, allReadOutcomes)) {
        expect(outcome).toEqual({ kind: "not-found" });
      }
      expect(preview.api.calls).toEqual([]);
    };

    expect(
      await requestInstalled(preview, () => loadAdministrationOrder(orderId))
    ).toEqual(localOnlyOrder(orderId, 75_000));

    granted = false;
    await expectNotFound();
    granted = true;
    review = true;
    await expectNotFound();
    review = false;
    deletionRequestedAt = new Date();
    await expectNotFound();
    expectNoLocalEffects();
  });

  test("fails closed on backend faults, malformed responses, unsupported RPCs, and closed scopes", async () => {
    const unavailablePreview = await openPaymentsPreview(own, {
      unavailable: () => true,
    });
    for (const outcome of await requestInstalled(
      unavailablePreview,
      allReadOutcomes
    )) {
      expect(outcome).toMatchObject({
        kind: "error",
        error: { _tag: "AdminPaymentsUnavailable" },
      });
    }

    const authDownPreview = await openPaymentsPreview(own, {
      getSession: () => Promise.reject(new Error("session store unavailable")),
    });
    for (const outcome of await requestInstalled(
      authDownPreview,
      allReadOutcomes
    )) {
      expect(outcome).toMatchObject({
        kind: "error",
        error: { _tag: "CallerAuthenticationUnavailable" },
      });
    }

    const malformedPreview = await openAdministrationPreview(
      own,
      serveMalformedPaymentsApi(own, disposables)
    );
    expect(
      await requestInstalled(malformedPreview, () =>
        outcomeOf(() =>
          loadOrdersList({ from: "2026-08-01", to: "2026-08-12" })
        )
      )
    ).toMatchObject({
      kind: "error",
      error: { _tag: "PreviewBackendUnavailable", reason: "protocol" },
    });
    expect(
      await requestInstalled(malformedPreview, () =>
        outcomeOf(() => loadAdministrationOperation(operationId))
      )
    ).toMatchObject({
      kind: "error",
      error: { _tag: "PreviewBackendUnavailable", reason: "protocol" },
    });

    const partialRpcs = RpcGroup.make(
      Rpc.make("AdminPayments.notServed", { success: Schema.Void })
    );
    const partialPreview = await openAdministrationPreview(own, {
      answer: serveAdministrationApi(own, disposables, (path) =>
        RpcServer.layerHttp({
          group: partialRpcs,
          path,
          protocol: "http",
          disableFatalDefects: true,
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              partialRpcs.toLayer({
                "AdminPayments.notServed": () => Effect.void,
              }),
              WorkspaceRpcSerialization,
              Logger.layer([])
            )
          )
        )
      ),
    });
    const downPreview = await openAdministrationPreview(own, {
      answer: async () => new Response(null, { status: 503 }),
    });
    for (const broken of [partialPreview, downPreview]) {
      for (const outcome of await requestInstalled(broken, allReadOutcomes)) {
        expect(outcome).toMatchObject({
          kind: "error",
          error: { _tag: "PreviewBackendUnavailable" },
        });
      }
    }

    const closingPreview = await openPaymentsPreview();
    const release = Promise.withResolvers<void>();
    let lateReads: ReturnType<typeof allReadOutcomes> | undefined;
    const closedError = {
      kind: "error",
      error: { _tag: "PreviewBackendUnavailable", reason: "authorization" },
    };

    await requestInstalled(closingPreview, async () => {
      lateReads = release.promise.then(allReadOutcomes);
    });
    release.resolve();
    for (const outcome of (await lateReads) ?? []) {
      expect(outcome).toMatchObject(closedError);
    }

    await requestInstalled(closingPreview, async () => {
      await closingPreview.close();
      for (const outcome of await allReadOutcomes()) {
        expect(outcome).toMatchObject(closedError);
      }
    });

    expect(closingPreview.api.calls).toEqual([]);
    expectNoLocalEffects();
  });

  test("isolates two concurrent installed previews and independent grant revocation", async () => {
    let siblingGranted = true;
    const ownPreview = await openPaymentsPreview(own, { orderAmount: 75_000 });
    const siblingPreview = await openPaymentsPreview(sibling, {
      orderAmount: 99_000,
      hasGrant: () => Effect.sync(() => siblingGranted),
    });

    const [ownOrder, siblingOrder] = await Promise.all([
      requestInstalled(ownPreview, () => loadAdministrationOrder(orderId)),
      requestInstalled(siblingPreview, () => loadAdministrationOrder(orderId)),
    ]);
    expect(ownOrder.link?.amount.value).toBe(75_000);
    expect(siblingOrder.link?.amount.value).toBe(99_000);

    siblingGranted = false;
    const [ownAfter, siblingAfter] = await Promise.all([
      requestInstalled(ownPreview, () =>
        outcomeOf(() => loadAdministrationOrder(orderId))
      ),
      requestInstalled(siblingPreview, () =>
        outcomeOf(() => loadAdministrationOrder(orderId))
      ),
    ]);
    expect(ownAfter).toEqual({
      kind: "ok",
      value: localOnlyOrder(orderId, 75_000),
    });
    expect(siblingAfter).toEqual({ kind: "not-found" });
    expectNoLocalEffects();
  });
});

describe("orders and operations pages outside an installed preview", () => {
  const requestOrdinary = <A>(run: () => Promise<A>) =>
    withAmbientEnv({ WORKSPACE_ADMIN_TRANSPORT: "local" }, () =>
      requestHeaders.run(
        new Headers({
          referer: "https://deskohub.test/cs-CZ/admin/orders",
          "x-deskohub-administration-path": "/cs-CZ/admin/orders",
        }),
        run
      )
    );

  test("preserves local authorization and local service reads", async () => {
    const [orders, order, operations, operation] = await requestOrdinary(() =>
      Promise.all([
        loadOrdersList({ from: "2026-08-01", to: "2026-08-12" }),
        loadAdministrationOrder(orderId),
        loadOperationsList({ from: "2026-08-01", to: "2026-08-12" }),
        loadAdministrationOperation(operationId),
      ])
    );

    expect(orders[1].items).toEqual([localOnlyOrder(orderId, 11_000)]);
    expect(order).toEqual(localOnlyOrder(orderId, 11_000));
    expect(operations[1]).toEqual({
      items: [],
      providerAvailable: false,
      truncated: false,
    });
    expect(operation).toEqual(localOnlyOperationDetail(operationId));
    expect(localAccess.reads()).toBeGreaterThan(0);
    expect(localBuilds).toBeGreaterThan(0);

    localBuilds = 0;
    localAccess.set("not-administrator");
    for (const outcome of await requestOrdinary(allReadOutcomes)) {
      expect(outcome).toEqual({ kind: "not-found" });
    }
    expect(localBuilds).toBe(0);
  });
});
