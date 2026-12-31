import "@/shared/polyfills/temporal";
import { pageOutcome as readPage } from "@/shared/testing/page-outcome.test-utils";
import "@/shared/testing/workspace-test-env";

import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import { previewApiRoutes } from "@deskohub/workspace-cloud-run/preview-api-routes";
import {
  type AdminReservationListRequest,
  AdminReservationsRpcs,
  AdminReservationsUnavailable,
  Caller,
  CallerContext,
  CallerForbidden,
  CallerUnauthenticated,
  decodeCallerHeaders,
  RequireAdministrator,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Redacted, Schema } from "effect";
import { HttpRouter } from "effect/http";
import { Rpc, RpcGroup, RpcServer } from "effect/rpc";
import { CustomerAuthentication } from "@/features/account/backend/customer-authentication.service";
import { testSessionProfile } from "@/features/account/backend/customer-authentication.test-utils";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { AccountRoleGrants } from "@/features/administrators/backend/account-role-grants.service";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import { reservationCustomerEmailSchema } from "@/features/reservation/reservation-contact";
import { QueuePublisher } from "@/shared/backend/queue/queue-publisher";
import {
  originOf,
  syntheticDatabaseUrl,
} from "@/shared/rpc/preview-cache-receiver.test-utils";
import {
  conflictingAmbientConfig,
  openScopedSession,
} from "@/shared/rpc/preview-frontend-request.test-utils";
import { runWithPreviewFrontendRequest } from "@/shared/rpc/preview-frontend-request-scope.server";
import {
  frontendWorld,
  own,
} from "@/shared/rpc/preview-frontend-session.test-utils";
import { apiEnv } from "@/shared/rpc/preview-frontend-startup.test-utils";
import {
  type AdministrationOverview,
  type AdministrationOverviewSource,
  type AdministrationReservationActivity,
  type AdministrationReservationListInput,
  AdministrationService,
} from "./administration.service";

const actor = {
  accountId: customerAccountIdSchema.make(crypto.randomUUID()),
  email: reservationCustomerEmailSchema.make(
    testEmailAddress("installed-reservations")
  ),
};

const session = {
  ...actor,
  deletionRequested: false,
  ...testSessionProfile,
};

let localSignedIn = true;
let localGranted = true;
let globalReleaseState: "on" | "off" = "on";
let routeLocale: "en-US" | "cs-CZ" = "en-US";
let requestHeaders = new Headers();
let accessLayerBuilds = 0;
let sessionReads = 0;
let grantReads = 0;
let connectionCalls = 0;
let queueBuilds = 0;
let localServiceBuilds = 0;
let globalReleaseReads = 0;
const localListInputs: Array<
  AdministrationReservationListInput & { readonly includePassDays?: boolean }
> = [];

mock.module("server-only", () => ({}));
const nextHeaders = await import("next/headers");
mock.module("next/headers", () => ({
  ...nextHeaders,
  cookies: async () => ({ get: () => undefined, getAll: () => [] }),
  headers: async () => requestHeaders,
}));
const nextServer = await import("next/server");
mock.module("next/server", () => ({
  ...nextServer,
  after: () => undefined,
  connection: () => {
    connectionCalls += 1;
    return Promise.resolve();
  },
}));
mock.module("next/root-params", () => ({
  locale: () => Promise.resolve(routeLocale),
}));
mock.module("@/features/feature-flags/backend/global-release.server", () => ({
  loadGlobalRelease: async () => {
    globalReleaseReads += 1;
    return globalReleaseState;
  },
}));

mock.module("@/shared/backend/queue/vercel-queue-publisher", () => ({
  VercelQueuePublisher: Layer.effect(
    QueuePublisher,
    Effect.sync(() => {
      queueBuilds += 1;
      return {
        publish: () => Effect.die("queue publish not expected"),
      };
    })
  ),
}));

mock.module(
  "@/features/administrators/server/administrator-access-layer.server",
  () => ({
    administratorAccessLayer: Layer.mergeAll(
      Layer.effect(
        CustomerAuthentication,
        Effect.sync(() => {
          accessLayerBuilds += 1;
          return {
            currentUser: Effect.sync(() => {
              sessionReads += 1;
              return localSignedIn ? session : null;
            }),
          };
        })
      ),
      Layer.effect(
        AccountRoleGrants,
        Effect.sync(() => {
          accessLayerBuilds += 1;
          return {
            grant: () => Effect.die("unused"),
            revoke: () => Effect.die("unused"),
            has: () =>
              Effect.sync(() => {
                grantReads += 1;
                return localGranted;
              }),
            lockHeld: () => Effect.die("unused"),
            list: () => Effect.die("unused"),
          };
        })
      )
    ),
  })
);

const customerId = DotyposCustomerIdSchema.make("customer-installed-list");
const reservationId = workspaceReservationIdSchema.make(
  "01980000-0000-7000-8000-000000000010"
);

const ranges = {
  today: { from: "2026-08-11", to: "2026-08-11" },
  upcoming: { from: "2026-08-12", to: "2026-09-10" },
  lastSevenDays: { from: "2026-08-05", to: "2026-08-11" },
};

const localSource: AdministrationOverviewSource = {
  currentDate: Temporal.PlainDate.from("2026-08-11"),
  ranges,
  reservations: { kind: "unavailable" },
  rows: [],
};

const localReservationOverview = {
  ranges,
  today: { completed: 0, unavailable: true, value: 0 },
  upcoming: { completed: 0, unavailable: true, value: 0 },
  lastSevenDays: { completed: 0, unavailable: true, value: 0 },
};

const localOverview: AdministrationOverview = {
  ...localReservationOverview,
  uniqueCustomers: { customers: [], unavailable: true, value: 0 },
  newCustomers: { customers: [], unavailable: true, value: 0 },
};

const remoteReservationOverview = {
  ranges,
  today: { completed: 1, unavailable: false, value: 2 },
  upcoming: { completed: 3, unavailable: false, value: 5 },
  lastSevenDays: { completed: 7, unavailable: false, value: 9 },
};

const remoteOverview: AdministrationOverview = {
  ...remoteReservationOverview,
  uniqueCustomers: {
    customers: [
      {
        customerId,
        customer: {
          id: customerId,
          displayName: "Remote Preview Customer",
          hasName: true,
          lifecycle: "active",
          email: null,
          phone: null,
        },
      },
    ],
    unavailable: false,
    value: 4,
  },
  newCustomers: {
    customers: [],
    unavailable: false,
    value: 1,
  },
};

const remoteActivity: AdministrationReservationActivity = {
  from: "2026-05-01",
  to: "2026-08-11",
  dates: [
    { date: "2026-08-10", count: 2 },
    { date: "2026-08-11", count: 6 },
  ],
};

const localReservationPage = {
  items: [],
  page: 1,
  pageCount: 1,
  total: 0,
  dateFilterUnavailable: false,
  dateSortUnavailable: false,
};

const remoteReservationPage = {
  items: [
    {
      id: reservationId,
      dotyposReservationId: null,
      customerId,
      customer: {
        id: customerId,
        displayName: "Remote List Customer",
        hasName: true,
        lifecycle: "active" as const,
        email: null,
        phone: null,
      },
      liveDetailsAvailable: true,
      startsAt: "2026-08-12T08:00:00Z",
      endsAt: "2026-08-12T16:00:00Z",
      setupStartsAt: null,
      date: "2026-08-12",
      type: "cowork" as const,
      product: { kind: "cowork" as const, tier: "basic" as const },
      typeLabel: "Cowork Basic",
      purpose: null,
      status: {
        group: "complete" as const,
        code: "complete" as const,
        label: "Complete",
      },
      statusNote: null,
      statusNoteCode: null,
      createdAt: "2026-08-10T09:00:00Z",
      latestPayment: null,
      updatedAt: "2026-08-10T09:05:00Z",
    },
  ],
  page: 2,
  pageCount: 4,
  total: 75,
  dateFilterUnavailable: false,
  dateSortUnavailable: false,
};

const originalLive = AdministrationService.Live;
const unused = (..._args: readonly unknown[]) => Effect.die("unused");
AdministrationService.Live = Layer.effect(
  AdministrationService,
  Effect.sync(() => {
    localServiceBuilds += 1;
    return {
      loadOverviewSource: () => Effect.succeed(localSource),
      loadOverview: () => Effect.succeed(localOverview),
      countReservationsNeedingAttention: () => Effect.succeed(1),
      countReservationsNeedingRefund: () => Effect.succeed(0),
      loadReservationActivity: () =>
        Effect.succeed({ from: "2026-05-01", to: "2026-08-11", dates: [] }),
      listReservations: (input) => {
        localListInputs.push(input);
        return Effect.succeed(localReservationPage);
      },
      exportReservations: unused,
      loadReservation: unused,
      loadReservationProduct: unused,
      findReservationId: unused,
      listBookings: unused,
      loadBooking: unused,
      loadBookingBreadcrumb: unused,
      listCustomers: unused,
      exportCustomers: unused,
      loadCustomerReservations: unused,
      loadCustomerActivity: unused,
      loadCustomerActivityStrict: unused,
      loadCustomerReservationActivity: unused,
      listOrders: unused,
      loadOrder: unused,
      listOperations: unused,
      loadOperation: unused,
    };
  })
);

const {
  loadAdministrationReservationsPage,
  loadAdministrationOverview,
  loadAdministrationReservationActivity,
  loadAdministrationReservationAttention,
  loadAdministrationReservationOverview,
} = await import("./page-data.server");
const { runAdministrationPage } = await import(
  "@/features/administrators/server/administration-request.server"
);

const pageOutcome = async <A>(load: () => Promise<A>) => {
  try {
    return await readPage(load);
  } catch (error) {
    return { kind: "error" as const, error };
  }
};
const settleOutcome = <A>(promise: Promise<A>) => pageOutcome(() => promise);

const callerLayer = Layer.succeed(CallerContext)((effect, { headers }) =>
  decodeCallerHeaders(headers).pipe(
    Effect.flatMap((value) => Effect.provideService(effect, Caller, value))
  )
);

type BackendAuthMode = "administrator" | "unauthenticated" | "forbidden";

const malformedRpcs = RpcGroup.make(
  Rpc.make("AdminReservations.getOverview", {
    success: Schema.Struct({ invalidShape: Schema.String }),
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.getReservationOverview", {
    success: Schema.Struct({ invalidShape: Schema.String }),
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.countReservationsNeedingAttention", {
    success: Schema.Struct({ invalidShape: Schema.String }),
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.countReservationsNeedingRefund", {
    success: Schema.Struct({ invalidShape: Schema.String }),
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.getReservationActivity", {
    success: Schema.Struct({ invalidShape: Schema.String }),
    error: AdminReservationsUnavailable,
  }),
  Rpc.make("AdminReservations.listReservations", {
    payload: Schema.Struct({}),
    success: Schema.Struct({ brokenList: Schema.String }),
    error: AdminReservationsUnavailable,
  })
)
  .middleware(RequireAdministrator)
  .middleware(CallerContext);
const disposables: (() => Promise<void>)[] = [];

const openAdminPreview = async (options?: {
  readonly auth?: BackendAuthMode;
  readonly malformed?: boolean;
  readonly unavailable?: boolean;
  readonly refundAuth?: BackendAuthMode;
}) => {
  const world = frontendWorld(own);
  let authMode: BackendAuthMode = options?.auth ?? "administrator";
  let unavailable = options?.unavailable ?? false;
  let refundAuth = options?.refundAuth;
  const seenCallers: Array<{
    readonly method: string;
    readonly locale: string;
    readonly cookie: string | undefined;
  }> = [];

  const receivedPayloads: Array<typeof AdminReservationListRequest.Type> = [];
  const requireAdmin = Layer.succeed(RequireAdministrator, (effect, req) =>
    Effect.flatMap(Caller, (caller) => {
      const tag = req.rpc._tag;
      seenCallers.push({
        method: tag,
        locale: caller.locale,
        cookie: caller.cookie,
      });
      const mode =
        tag === "AdminReservations.countReservationsNeedingRefund" &&
        refundAuth !== undefined
          ? refundAuth
          : authMode;
      if (mode === "unauthenticated") {
        return Effect.fail(new CallerUnauthenticated());
      }
      if (mode === "forbidden") {
        return Effect.fail(new CallerForbidden());
      }
      return Effect.provideService(effect, CurrentAdministrationCaller, {
        actor,
        channel: { _tag: "AdminUi" },
      });
    })
  );

  const unusedHandler = () => Effect.die("unexpected rpc method");
  const serverRoutes = options?.malformed
    ? previewApiRoutes(
        {
          expected: own,
          env: apiEnv(own),
          databaseUrl: Redacted.make(syntheticDatabaseUrl),
        },
        (path) =>
          RpcServer.layerHttp({
            group: malformedRpcs,
            path,
            protocol: "http",
            disableFatalDefects: true,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                callerLayer,
                requireAdmin,
                malformedRpcs.toLayer({
                  "AdminReservations.getOverview": () =>
                    Effect.succeed({ invalidShape: "corrupt-overview" }),
                  "AdminReservations.getReservationOverview": () =>
                    Effect.succeed({
                      invalidShape: "corrupt-reservation-overview",
                    }),
                  "AdminReservations.countReservationsNeedingAttention": () =>
                    Effect.succeed({ invalidShape: "corrupt-attention" }),
                  "AdminReservations.countReservationsNeedingRefund": () =>
                    Effect.succeed({ invalidShape: "corrupt-refunds" }),
                  "AdminReservations.getReservationActivity": () =>
                    Effect.succeed({ invalidShape: "corrupt-activity" }),
                  "AdminReservations.listReservations": () =>
                    Effect.succeed({ brokenList: "invalid-page-payload" }),
                }),
                WorkspaceRpcSerialization
              )
            )
          )
      )
    : previewApiRoutes(
        {
          expected: own,
          env: apiEnv(own),
          databaseUrl: Redacted.make(syntheticDatabaseUrl),
        },
        (path) =>
          RpcServer.layerHttp({
            group: AdminReservationsRpcs,
            path,
            protocol: "http",
            disableFatalDefects: true,
          }).pipe(
            Layer.provide(
              Layer.mergeAll(
                callerLayer,
                requireAdmin,
                AdminReservationsRpcs.toLayer({
                  "AdminReservations.getOverview": () =>
                    unavailable
                      ? Effect.fail(new AdminReservationsUnavailable())
                      : Effect.succeed(remoteOverview),
                  "AdminReservations.getReservationOverview": () =>
                    unavailable
                      ? Effect.fail(new AdminReservationsUnavailable())
                      : Effect.succeed(remoteReservationOverview),
                  "AdminReservations.countReservationsNeedingAttention": () =>
                    unavailable
                      ? Effect.fail(new AdminReservationsUnavailable())
                      : Effect.succeed(4),
                  "AdminReservations.countReservationsNeedingRefund": () =>
                    unavailable
                      ? Effect.fail(new AdminReservationsUnavailable())
                      : Effect.succeed(2),
                  "AdminReservations.getReservationActivity": () =>
                    unavailable
                      ? Effect.fail(new AdminReservationsUnavailable())
                      : Effect.succeed(remoteActivity),
                  "AdminReservations.listReservations": (payload) => {
                    receivedPayloads.push(payload);
                    return unavailable
                      ? Effect.fail(new AdminReservationsUnavailable())
                      : Effect.succeed(remoteReservationPage);
                  },
                  "AdminReservations.exportReservations": unusedHandler,
                  "AdminReservations.getReservation": unusedHandler,
                  "AdminReservations.getReservationProduct": unusedHandler,
                  "AdminReservations.findReservationId": unusedHandler,
                  "AdminReservations.listBookings": unusedHandler,
                  "AdminReservations.getBooking": unusedHandler,
                  "AdminReservations.getBookingBreadcrumb": unusedHandler,
                  "AdminReservations.cancelReservation": unusedHandler,
                  "AdminReservations.restoreReservation": unusedHandler,
                  "AdminReservations.settleWithdrawal": unusedHandler,
                  "AdminReservations.mutateAccess": unusedHandler,
                }),
                WorkspaceRpcSerialization
              )
            )
          )
      );

  const server = HttpRouter.toWebHandler(serverRoutes, { disableLogger: true });
  world.provider.answer = (request) => server.handler(request);

  const fixture = await openScopedSession(world);
  disposables.push(async () => {
    await fixture.close();
    await server.dispose();
    await world.dispose();
  });

  return {
    origin: originOf(own),
    session: fixture.session,
    close: fixture.close,
    seenCallers,
    envelopes: world.envelopes,
    receivedPayloads,
    setAuth: (mode: BackendAuthMode) => {
      authMode = mode;
    },
    setUnavailable: (value: boolean) => {
      unavailable = value;
    },
    setRefundAuth: (mode: BackendAuthMode | undefined) => {
      refundAuth = mode;
    },
  };
};

const runInInstalledPreview = async <A>(
  preview: Awaited<ReturnType<typeof openAdminPreview>>,
  path: string,
  run: () => Promise<A>
): Promise<A> => {
  const pending = runWithPreviewFrontendRequest(
    preview.session,
    new Request(`${preview.origin}${path}`),
    run
  );
  if (!pending) throw new Error("expected an active installed preview request");
  return pending;
};
const flushMicrotasksAndTimers = () =>
  new Promise((resolve) => setTimeout(resolve, 0));

const unhandledRejections: unknown[] = [];
const onUnhandledRejection: NodeJS.UnhandledRejectionListener = (reason) => {
  unhandledRejections.push(reason);
};

const ambientFetch = spyOn(globalThis, "fetch").mockImplementation(
  Object.assign(
    async () => {
      throw new Error("unexpected ambient fetch");
    },
    { preconnect: () => {} }
  )
);

const expectNoLocalExecution = () => {
  expect(accessLayerBuilds).toBe(0);
  expect(sessionReads).toBe(0);
  expect(grantReads).toBe(0);
  expect(localServiceBuilds).toBe(0);
  expect(queueBuilds).toBe(0);
  expect(globalReleaseReads).toBe(0);
};

beforeAll(() => {
  process.on("unhandledRejection", onUnhandledRejection);
});

beforeEach(() => {
  localSignedIn = true;
  localGranted = true;
  globalReleaseState = "on";
  routeLocale = "en-US";
  requestHeaders = new Headers({
    cookie:
      "__Secure-better-auth.session_token=synthetic-preview-session; untrusted=drop-me",
    "x-deskohub-administration-path": "/cs-CZ/admin/reservations?page=2",
  });
  accessLayerBuilds = 0;
  sessionReads = 0;
  grantReads = 0;
  connectionCalls = 0;
  queueBuilds = 0;
  localServiceBuilds = 0;
  globalReleaseReads = 0;
  localListInputs.length = 0;
  unhandledRejections.length = 0;
  ambientFetch.mockClear();
});

afterEach(async () => {
  await flushMicrotasksAndTimers();
  await Promise.all(disposables.splice(0).map((dispose) => dispose()));
  expect(unhandledRejections).toEqual([]);
  expect(ambientFetch).not.toHaveBeenCalled();
});

afterAll(() => {
  process.off("unhandledRejection", onUnhandledRejection);
  AdministrationService.Live = originalLive;
  ambientFetch.mockRestore();
});

describe("installed administration overview reads", () => {
  beforeEach(() => {
    requestHeaders.set("x-deskohub-administration-path", "/cs-CZ/admin");
  });
  test("loads all four overview sections from protected backend RPCs with forwarded locale and session cookie and zero local services", async () => {
    routeLocale = "cs-CZ";
    const preview = await openAdminPreview();

    const [overview, reservationOverview, attention, activity] =
      await runInInstalledPreview(preview, "/cs-CZ/admin", () =>
        Promise.all([
          loadAdministrationOverview(),
          loadAdministrationReservationOverview(),
          loadAdministrationReservationAttention(),
          loadAdministrationReservationActivity(),
        ])
      );

    expect(overview).toEqual(remoteOverview);
    expect(reservationOverview).toEqual(remoteReservationOverview);
    expect(attention).toEqual({ attention: 4, refunds: 2 });
    expect(activity).toEqual(remoteActivity);

    expect(preview.seenCallers.map(({ method }) => method).toSorted()).toEqual([
      "AdminReservations.countReservationsNeedingAttention",
      "AdminReservations.countReservationsNeedingRefund",
      "AdminReservations.getOverview",
      "AdminReservations.getReservationActivity",
      "AdminReservations.getReservationOverview",
    ]);
    for (const caller of preview.seenCallers) {
      expect(caller.locale).toBe("cs-CZ");
      expect(caller.cookie).toBe(
        "__Secure-better-auth.session_token=synthetic-preview-session"
      );
    }
    const rpcEnvelopes = preview.envelopes.filter(
      ({ method }) => method === "POST"
    );
    expect(rpcEnvelopes.length).toBeGreaterThanOrEqual(5);
    for (const envelope of rpcEnvelopes) {
      expect(envelope.bound).toBe(true);
      expect(envelope.privateRequest).toBe(true);
      expect(envelope.authorized).toBe(true);
    }
    expect(connectionCalls).toBe(4);
    expectNoLocalExecution();
  });

  test("redirects signed-out callers and returns 404 for non-administrators across all four overview reads without local calls", async () => {
    routeLocale = "cs-CZ";
    const preview = await openAdminPreview({ auth: "unauthenticated" });

    const signedOut = await runInInstalledPreview(
      preview,
      "/cs-CZ/admin",
      async () => [
        await pageOutcome(loadAdministrationOverview),
        await pageOutcome(loadAdministrationReservationOverview),
        await pageOutcome(loadAdministrationReservationAttention),
        await pageOutcome(loadAdministrationReservationActivity),
      ]
    );
    for (const outcome of signedOut) {
      expect(outcome).toEqual({
        kind: "redirect",
        location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin")}`,
      });
    }

    preview.setAuth("forbidden");
    const forbidden = await runInInstalledPreview(
      preview,
      "/cs-CZ/admin",
      async () => [
        await pageOutcome(loadAdministrationOverview),
        await pageOutcome(loadAdministrationReservationOverview),
        await pageOutcome(loadAdministrationReservationAttention),
        await pageOutcome(loadAdministrationReservationActivity),
      ]
    );
    for (const outcome of forbidden) {
      expect(outcome).toEqual({ kind: "not-found" });
    }

    preview.setAuth("administrator");
    preview.setRefundAuth("forbidden");
    const partialForbidden = await runInInstalledPreview(
      preview,
      "/cs-CZ/admin",
      () => pageOutcome(loadAdministrationReservationAttention)
    );
    expect(partialForbidden).toEqual({ kind: "not-found" });

    expectNoLocalExecution();
  });

  test("fails closed on backend unavailability and malformed wire responses without building local services", async () => {
    const unavailablePreview = await openAdminPreview({ unavailable: true });

    const unavailableOutcomes = await runInInstalledPreview(
      unavailablePreview,
      "/en-US/admin",
      async () => [
        await pageOutcome(loadAdministrationOverview),
        await pageOutcome(loadAdministrationReservationOverview),
        await pageOutcome(loadAdministrationReservationAttention),
        await pageOutcome(loadAdministrationReservationActivity),
      ]
    );
    for (const outcome of unavailableOutcomes) {
      expect(outcome).toMatchObject({
        kind: "error",
        error: { _tag: "AdminReservationsUnavailable" },
      });
    }

    const malformedPreview = await openAdminPreview({
      malformed: true,
    });
    const malformedOutcomes = await runInInstalledPreview(
      malformedPreview,
      "/en-US/admin",
      async () => [
        await pageOutcome(loadAdministrationOverview),
        await pageOutcome(loadAdministrationReservationOverview),
        await pageOutcome(loadAdministrationReservationAttention),
        await pageOutcome(loadAdministrationReservationActivity),
      ]
    );
    for (const outcome of malformedOutcomes) {
      expect(outcome).toMatchObject({
        kind: "error",
        error: { _tag: "PreviewBackendUnavailable", reason: "protocol" },
      });
    }
    expectNoLocalExecution();
  });

  test("refuses closed and late-running installed preview scopes without issuing RPCs or falling back to local services", async () => {
    const preview = await openAdminPreview();
    let lateOverview:
      | Promise<Awaited<ReturnType<typeof pageOutcome>>>
      | undefined;
    let lateAttention:
      | Promise<Awaited<ReturnType<typeof pageOutcome>>>
      | undefined;

    await runInInstalledPreview(preview, "/en-US/admin", async () => {
      await preview.close();

      const closed = [
        await pageOutcome(loadAdministrationOverview),
        await pageOutcome(loadAdministrationReservationOverview),
        await pageOutcome(loadAdministrationReservationAttention),
        await pageOutcome(loadAdministrationReservationActivity),
      ];
      for (const outcome of closed) {
        expect(outcome).toMatchObject({
          kind: "error",
          error: { _tag: "PreviewBackendUnavailable", reason: "authorization" },
        });
      }

      const release = Promise.withResolvers<void>();
      lateOverview = release.promise.then(() =>
        pageOutcome(loadAdministrationOverview)
      );
      lateAttention = release.promise.then(() =>
        pageOutcome(loadAdministrationReservationAttention)
      );
      queueMicrotask(() => release.resolve());
    });

    expect(await lateOverview).toMatchObject({
      kind: "error",
      error: { _tag: "PreviewBackendUnavailable", reason: "authorization" },
    });
    expect(await lateAttention).toMatchObject({
      kind: "error",
      error: { _tag: "PreviewBackendUnavailable", reason: "authorization" },
    });
    expect(preview.seenCallers).toEqual([]);
    expectNoLocalExecution();
  });

  test("keeps non-opted-in administration routes closed in installed preview and preserves ordinary local overview reads outside preview scope", async () => {
    const preview = await openAdminPreview();
    const nonOptedIn = await runInInstalledPreview(
      preview,
      `/en-US/admin/orders/${reservationId}`,
      () =>
        pageOutcome(() =>
          runAdministrationPage(
            "administration.overview",
            Effect.succeed(localOverview),
            Layer.empty
          )
        )
    );
    expect(nonOptedIn).toEqual({ kind: "not-found" });
    expectNoLocalExecution();

    // Outside installed preview scope, ordinary local authorization and local service run.
    const ordinary = await Effect.runPromise(
      Effect.promise(() =>
        Promise.all([
          loadAdministrationOverview(),
          loadAdministrationReservationOverview(),
          loadAdministrationReservationAttention(),
          loadAdministrationReservationActivity(),
        ])
      ).pipe(Effect.provide(conflictingAmbientConfig))
    );
    expect(ordinary[0]).toEqual(localOverview);
    expect(ordinary[1]).toEqual(localReservationOverview);
    expect(ordinary[2]).toEqual({ attention: 1, refunds: 0 });
    expect(ordinary[3]).toEqual({
      from: "2026-05-01",
      to: "2026-08-11",
      dates: [],
    });
    expect(accessLayerBuilds).toBeGreaterThan(0);
    expect(localServiceBuilds).toBeGreaterThan(0);

    localSignedIn = false;
    expect(await pageOutcome(loadAdministrationOverview)).toEqual({
      kind: "redirect",
      location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin")}`,
    });

    localSignedIn = true;
    localGranted = false;
    expect(await pageOutcome(loadAdministrationOverview)).toEqual({
      kind: "not-found",
    });
  });
});

describe("installed administration reservation list", () => {
  test("parses search params, runs a single protected list RPC without pass days, and shares the result across input and result", async () => {
    routeLocale = "cs-CZ";
    globalReleaseState = "on";
    const preview = await openAdminPreview();

    const loaded = await runInInstalledPreview(
      preview,
      "/cs-CZ/admin/reservations?page=2",
      async () => {
        const page = loadAdministrationReservationsPage(
          Promise.resolve({
            customerId,
            direction: "asc",
            from: "2026-08-01",
            page: "2",
            sort: "date",
            status: "complete",
            to: "2026-08-31",
            type: "cowork",
          })
        );
        const [input, result] = await Promise.all([page.input, page.result]);
        return { input, result };
      }
    );

    expect(loaded.input).toEqual({
      customerId,
      direction: "asc",
      from: "2026-08-01",
      page: 2,
      sort: "date",
      status: "complete",
      to: "2026-08-31",
      type: "cowork",
    });
    expect(loaded.result).toEqual(remoteReservationPage);

    expect(preview.seenCallers).toEqual([
      {
        method: "AdminReservations.listReservations",
        locale: "cs-CZ",
        cookie: "__Secure-better-auth.session_token=synthetic-preview-session",
      },
    ]);
    expect(preview.receivedPayloads).toEqual([
      {
        customerId,
        direction: "asc",
        from: "2026-08-01",
        page: 2,
        sort: "date",
        status: "complete",
        to: "2026-08-31",
        type: "cowork",
      },
    ]);
    expect(preview.receivedPayloads[0]?.includePassDays).toBeUndefined();
    expect(connectionCalls).toBe(1);
    expectNoLocalExecution();
  });

  test("waits for request connection before reading default date range and normalizes legacy and invalid query params", async () => {
    const preview = await openAdminPreview();
    const originalNow = Temporal.Now.instant;
    const connectionAtNowRead: number[] = [];
    Temporal.Now.instant = () => {
      connectionAtNowRead.push(connectionCalls);
      return Temporal.Instant.from("2026-08-12T10:00:00Z");
    };

    try {
      const defaults = await runInInstalledPreview(
        preview,
        "/en-US/admin/reservations",
        async () => {
          const page = loadAdministrationReservationsPage(
            Promise.resolve({ page: "0", status: "not-a-status" })
          );
          return { input: await page.input, result: await page.result };
        }
      );
      expect(defaults.input).toEqual({
        direction: "desc",
        from: "2026-01-01",
        page: 1,
        sort: "created",
      });
      expect(connectionAtNowRead).toEqual([1]);

      const legacyDate = await runInInstalledPreview(
        preview,
        "/en-US/admin/reservations?date=2026-08-12",
        async () => {
          const page = loadAdministrationReservationsPage(
            Promise.resolve({ date: "2026-08-12" })
          );
          return { input: await page.input, result: await page.result };
        }
      );
      expect(legacyDate.input).toEqual({
        direction: "desc",
        from: "2026-08-12",
        page: 1,
        sort: "created",
        to: "2026-08-12",
      });
    } finally {
      Temporal.Now.instant = originalNow;
    }

    expect(preview.receivedPayloads).toEqual([
      {
        direction: "desc",
        from: "2026-01-01",
        page: 1,
        sort: "created",
      },
      {
        direction: "desc",
        from: "2026-08-12",
        page: 1,
        sort: "created",
        to: "2026-08-12",
      },
    ]);
    expectNoLocalExecution();
  });

  test("gates parsed inputs behind authentication for signed-out callers with one RPC call and zero unhandled rejections", async () => {
    routeLocale = "cs-CZ";
    const preview = await openAdminPreview({
      auth: "unauthenticated",
    });

    const expectedRedirect = {
      kind: "redirect" as const,
      location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin/reservations?page=2")}`,
    };

    const both = await runInInstalledPreview(
      preview,
      "/cs-CZ/admin/reservations?page=2",
      async () => {
        const page = loadAdministrationReservationsPage(
          Promise.resolve({ page: "2" })
        );
        return Promise.all([
          settleOutcome(page.input),
          settleOutcome(page.result),
        ]);
      }
    );
    expect(both).toEqual([expectedRedirect, expectedRedirect]);
    expect(preview.seenCallers).toHaveLength(1);

    const onlyResult = await runInInstalledPreview(
      preview,
      "/cs-CZ/admin/reservations?page=2",
      () =>
        settleOutcome(
          loadAdministrationReservationsPage(Promise.resolve({ page: "2" }))
            .result
        )
    );
    expect(onlyResult).toEqual(expectedRedirect);
    expect(preview.seenCallers).toHaveLength(2);

    const onlyInput = await runInInstalledPreview(
      preview,
      "/cs-CZ/admin/reservations?page=2",
      () =>
        settleOutcome(
          loadAdministrationReservationsPage(Promise.resolve({ page: "2" }))
            .input
        )
    );
    expect(onlyInput).toEqual(expectedRedirect);
    expect(preview.seenCallers).toHaveLength(3);

    // Delayed await (as when a Server Component awaits locale before JSX reads input/result)
    // must still reject both projections without emitting an unhandled rejection.
    const delayed = await runInInstalledPreview(
      preview,
      "/cs-CZ/admin/reservations?page=2",
      async () => {
        const page = loadAdministrationReservationsPage(
          Promise.resolve({ page: "2" })
        );
        await flushMicrotasksAndTimers();
        return Promise.all([
          settleOutcome(page.input),
          settleOutcome(page.result),
        ]);
      }
    );
    expect(delayed).toEqual([expectedRedirect, expectedRedirect]);
    expect(preview.seenCallers).toHaveLength(4);

    await flushMicrotasksAndTimers();
    expect(unhandledRejections).toEqual([]);
    expectNoLocalExecution();
  });

  test("gates parsed inputs behind administrator grant for forbidden callers with one RPC call and zero unhandled rejections", async () => {
    const preview = await openAdminPreview({ auth: "forbidden" });

    const both = await runInInstalledPreview(
      preview,
      "/en-US/admin/reservations",
      async () => {
        const page = loadAdministrationReservationsPage(Promise.resolve({}));
        return Promise.all([
          settleOutcome(page.input),
          settleOutcome(page.result),
        ]);
      }
    );
    expect(both).toEqual([{ kind: "not-found" }, { kind: "not-found" }]);
    expect(preview.seenCallers).toHaveLength(1);

    const onlyResult = await runInInstalledPreview(
      preview,
      "/en-US/admin/reservations",
      () =>
        settleOutcome(
          loadAdministrationReservationsPage(Promise.resolve({})).result
        )
    );
    expect(onlyResult).toEqual({ kind: "not-found" });
    expect(preview.seenCallers).toHaveLength(2);

    const onlyInput = await runInInstalledPreview(
      preview,
      "/en-US/admin/reservations",
      () =>
        settleOutcome(
          loadAdministrationReservationsPage(Promise.resolve({})).input
        )
    );
    expect(onlyInput).toEqual({ kind: "not-found" });
    expect(preview.seenCallers).toHaveLength(3);

    await flushMicrotasksAndTimers();
    expect(unhandledRejections).toEqual([]);
    expectNoLocalExecution();
  });

  test("fails closed on backend unavailability and malformed wire responses without local calls or unhandled rejections", async () => {
    const unavailablePreview = await openAdminPreview({
      unavailable: true,
    });

    const unavailableBoth = await runInInstalledPreview(
      unavailablePreview,
      "/en-US/admin/reservations",
      async () => {
        const page = loadAdministrationReservationsPage(Promise.resolve({}));
        return Promise.all([
          settleOutcome(page.input),
          settleOutcome(page.result),
        ]);
      }
    );
    for (const outcome of unavailableBoth) {
      expect(outcome).toMatchObject({
        kind: "error",
        error: { _tag: "AdminReservationsUnavailable" },
      });
    }
    expect(unavailablePreview.seenCallers).toHaveLength(1);

    const malformedPreview = await openAdminPreview({
      malformed: true,
    });
    const malformedOnlyResult = await runInInstalledPreview(
      malformedPreview,
      "/en-US/admin/reservations",
      () =>
        settleOutcome(
          loadAdministrationReservationsPage(Promise.resolve({})).result
        )
    );
    expect(malformedOnlyResult).toMatchObject({
      kind: "error",
      error: { _tag: "PreviewBackendUnavailable", reason: "protocol" },
    });
    expect(malformedPreview.seenCallers).toHaveLength(1);

    await flushMicrotasksAndTimers();
    expect(unhandledRejections).toEqual([]);
    expectNoLocalExecution();
  });

  test("refuses closed and late-running installed preview scopes without RPCs, local calls, or unhandled rejections", async () => {
    const preview = await openAdminPreview();
    let lateInput:
      | Promise<Awaited<ReturnType<typeof settleOutcome>>>
      | undefined;
    let lateResult:
      | Promise<Awaited<ReturnType<typeof settleOutcome>>>
      | undefined;

    await runInInstalledPreview(
      preview,
      "/en-US/admin/reservations",
      async () => {
        await preview.close();

        const closedPage = loadAdministrationReservationsPage(
          Promise.resolve({ page: "2" })
        );
        expect(await settleOutcome(closedPage.input)).toMatchObject({
          kind: "error",
          error: { _tag: "PreviewBackendUnavailable", reason: "authorization" },
        });
        expect(await settleOutcome(closedPage.result)).toMatchObject({
          kind: "error",
          error: { _tag: "PreviewBackendUnavailable", reason: "authorization" },
        });

        const release = Promise.withResolvers<void>();
        lateInput = release.promise.then(() =>
          settleOutcome(
            loadAdministrationReservationsPage(Promise.resolve({})).input
          )
        );
        lateResult = release.promise.then(() =>
          settleOutcome(
            loadAdministrationReservationsPage(Promise.resolve({})).result
          )
        );
        queueMicrotask(() => release.resolve());
      }
    );

    expect(await lateInput).toMatchObject({
      kind: "error",
      error: { _tag: "PreviewBackendUnavailable", reason: "authorization" },
    });
    expect(await lateResult).toMatchObject({
      kind: "error",
      error: { _tag: "PreviewBackendUnavailable", reason: "authorization" },
    });
    await flushMicrotasksAndTimers();
    expect(preview.seenCallers).toEqual([]);
    expect(unhandledRejections).toEqual([]);
    expectNoLocalExecution();
  });

  test("preserves ordinary local authorization, pass visibility flag, and list reads outside installed preview scope", async () => {
    globalReleaseState = "on";
    const openPasses = await Effect.runPromise(
      Effect.promise(async () => {
        const page = loadAdministrationReservationsPage(
          Promise.resolve({ page: "2", from: "2026-08-01", to: "2026-08-31" })
        );
        return { input: await page.input, result: await page.result };
      }).pipe(Effect.provide(conflictingAmbientConfig))
    );
    expect(openPasses.input).toEqual({
      direction: "desc",
      from: "2026-08-01",
      page: 2,
      sort: "created",
      to: "2026-08-31",
    });
    expect(openPasses.result).toEqual(localReservationPage);
    expect(localListInputs.at(-1)?.includePassDays).toBe(true);

    globalReleaseState = "off";
    const closedPasses = loadAdministrationReservationsPage(
      Promise.resolve({ from: "2026-08-01", to: "2026-08-31" })
    );
    await Promise.all([closedPasses.input, closedPasses.result]);
    expect(localListInputs.at(-1)?.includePassDays).toBeUndefined();

    localSignedIn = false;
    const signedOutPage = loadAdministrationReservationsPage(
      Promise.resolve({})
    );
    expect(await settleOutcome(signedOutPage.result)).toEqual({
      kind: "redirect",
      location: `/cs-CZ/auth/sign-in?returnTo=${encodeURIComponent("/cs-CZ/admin/reservations?page=2")}`,
    });

    localSignedIn = true;
    localGranted = false;
    const forbiddenPage = loadAdministrationReservationsPage(
      Promise.resolve({})
    );
    expect(await settleOutcome(forbiddenPage.result)).toEqual({
      kind: "not-found",
    });
  });
});
