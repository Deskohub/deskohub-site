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
import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposTableIdSchema,
} from "@deskohub/dotypos";
import { NexiOrderIdSchema } from "@deskohub/nexi";
import { adminReservationsRpcHandlersOver } from "@deskohub/workspace-backend/features/administration/admin-reservations-rpc-handlers";
import { AdministrationReservationReads } from "@deskohub/workspace-backend/features/administration/administration-reservation-reads.service";
import { ReservationAccessAdministrationError } from "@deskohub/workspace-backend/features/administration/reservation-access-administration.service";
import { ReservationAdministrationError } from "@deskohub/workspace-backend/features/administration/reservation-administration.service";
import { StandaloneHostFeatureFlagSources } from "@deskohub/workspace-backend/features/feature-flags/backend/standalone-feature-flag-sources";
import { WithdrawalUnavailableError } from "@deskohub/workspace-backend/features/withdrawal/backend/withdrawal-recording";
import { CacheInvalidation } from "@deskohub/workspace-backend/shared/cache-invalidation";
import { withAmbientEnv } from "@deskohub/workspace-backend/shared/preview-runtime.test-utils";
import { inMemoryAdministrationActionLog } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import { recordAdministratorAccess } from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import { WorkspaceRpcSerialization } from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger, Option, Schema } from "effect";
import { Rpc, RpcGroup, RpcServer } from "effect/rpc";
import { mockAdministratorAccess } from "@/features/administrators/server/administrator-access.test-utils";
import type { Locale } from "@/features/i18n";
import { QueuePublisher } from "@/shared/backend/queue/queue-publisher";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { own, sibling } from "@/shared/rpc/preview-frontend-session.test-utils";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";
import { administrationHref } from "./administration-href";
import { formatAdministrationDateTime } from "./formatters";
import {
  administrationHeaders,
  administrationPreviewFixtures,
  serveAdministrationApi,
} from "./installed-administration.test-utils";
import {
  installedReservations,
  type ReservationsApiOptions,
} from "./installed-reservations.test-utils";
import {
  getReservationAccessErrorMessage,
  getReservationCancellationErrorMessage,
  getReservationRestorationErrorMessage,
} from "./reservation-error-messages";
import { getAdministrationReservationProductTitle } from "./reservation-product";
import { monitorWebsiteProviders } from "./website-providers.test-utils";

let routeLocale: Locale = "cs-CZ";
let connectionCalls = 0;
let localBuilds = 0;
let queueBuilds = 0;
const updatedTags: string[] = [];
const revalidatedPaths: string[] = [];
const requestHeaders = administrationHeaders("/cs-CZ/admin/reservations");
const localAccess = mockAdministratorAccess("installed-reservations-local");
const localActionLog = inMemoryAdministrationActionLog();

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
mock.module("@/shared/backend/queue/vercel-queue-publisher", () => ({
  VercelQueuePublisher: Layer.effect(
    QueuePublisher,
    Effect.sync(() => {
      queueBuilds += 1;
      return { publish: () => Effect.die("queue publish not expected") };
    })
  ),
}));

const expectNoWebsiteProviders = await monitorWebsiteProviders();

const countingLocalBuilds = <A, E, R>(layer: Layer.Layer<A, E, R>) =>
  Layer.unwrap(
    Effect.sync(() => {
      localBuilds += 1;
      return layer;
    })
  );

const { AdministrationActionLog } = await import(
  "@/features/admin-cli/administration-action-log.service"
);
const originalActionLogLive = AdministrationActionLog.Live;
AdministrationActionLog.Live = localActionLog.layer;

const { AdministrationService } = await import("./administration.service");
const originalAdministrationLive = AdministrationService.Live;
AdministrationService.Live = countingLocalBuilds(
  Layer.mock(AdministrationService)({
    loadReservation: () => Effect.succeed(reservationDetail("Local")),
    loadReservationProduct: () =>
      Effect.succeed({ kind: "cowork" as const, tier: "basic" as const }),
    findReservationId: () => Effect.succeed(reservationId),
    listBookings: () => Effect.succeed(bookingPage("Local Desk")),
    loadBooking: () => Effect.succeed(bookingDetail("Local Desk")),
    loadBookingBreadcrumb: () =>
      Effect.succeed({
        startsAt: "2026-08-12T08:00:00Z",
        tableName: "Local Desk",
      }),
  })
);

const { ReservationAdministrationService } = await import(
  "./reservation-administration.service"
);
const originalReservationAdminLive = ReservationAdministrationService.Live;
ReservationAdministrationService.Live = countingLocalBuilds(
  Layer.mock(ReservationAdministrationService)({
    cancel: () => Effect.succeed(cancelSuccess),
    restore: () => Effect.succeed(restoreSuccess),
  })
);

const { WithdrawalService } = await import(
  "@/features/withdrawal/backend/withdrawal.service"
);
const originalWithdrawalLive = WithdrawalService.Live;
WithdrawalService.Live = countingLocalBuilds(
  Layer.mock(WithdrawalService)({
    settleNow: () =>
      Effect.succeed(
        Option.some({
          outcome: "settled" as const,
          withdrawal: contractWithdrawal,
        })
      ),
  })
);

const { ReservationAccessAdministration } = await import(
  "./reservation-access-administration.service"
);
const {
  accessGrantIssued,
  bookingDetail,
  bookingId,
  bookingPage,
  cancelSuccess,
  contractWithdrawal,
  missingBookingId,
  missingReservationId,
  noisyCookies,
  operator,
  otherSessionCookie,
  outcomeOf,
  refundedPaymentFixture,
  reservationDetail,
  reservationId,
  restoreSuccess,
  secondOperator,
  serveMalformedReservationsApi,
  serveReservationsApi,
  sessionCookie,
} = installedReservations({
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
  DotyposTableIdSchema,
  NexiOrderIdSchema,
  adminReservationsRpcHandlersOver,
  AdministrationReservationReads,
  ReservationAccessAdministration,
  ReservationAccessAdministrationError,
  ReservationAdministrationError,
  ReservationAdministrationService,
  StandaloneHostFeatureFlagSources,
  WithdrawalService,
  WithdrawalUnavailableError,
  CacheInvalidation,
  recordAdministratorAccess,
});

const originalAccessLive = ReservationAccessAdministration.Live;
ReservationAccessAdministration.Live = countingLocalBuilds(
  Layer.mock(ReservationAccessAdministration)({
    mutate: () => Effect.succeed(accessGrantIssued),
  })
);

const {
  loadAdministrationBooking,
  loadAdministrationBookingBreadcrumbLabel,
  loadAdministrationBookingsPage,
  loadAdministrationReservation,
  loadAdministrationReservationBreadcrumbLabel,
} = await import("./page-data.server");
const {
  cancelAdministrationReservation,
  getAdministrationReservation,
  mutateReservationAccess,
  restoreAdministrationReservation,
  settleAdministrationReservationWithdrawal,
} = await import("./actions");
const { m } = await import("./i18n");

const workspaceLogs = captureWorkspaceLogs();
const { disposables, openAdministrationPreview } =
  administrationPreviewFixtures();

const openReservationsPreview = (
  target: PreviewProofTarget = own,
  options: ReservationsApiOptions = {}
) =>
  openAdministrationPreview(
    target,
    serveReservationsApi(target, disposables, options)
  );

type Preview = Pick<
  Awaited<ReturnType<typeof openReservationsPreview>>,
  "origin" | "session"
>;

const requestInstalled = <A>(
  preview: Preview,
  run: () => Promise<A>,
  {
    cookie = noisyCookies,
    path = "/cs-CZ/admin/reservations",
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

const loadBookingsList = (searchParams: Record<string, string> = {}) => {
  const page = loadAdministrationBookingsPage(Promise.resolve(searchParams));
  return Promise.all([page.input, page.result]);
};

const readLoaders = [
  () => loadAdministrationReservation(reservationId),
  () => loadAdministrationReservationBreadcrumbLabel(reservationId, "cs-CZ"),
  () => loadBookingsList({ date: "2026-08-12" }),
  () => loadAdministrationBooking(bookingId),
  () => loadAdministrationBookingBreadcrumbLabel(bookingId, "cs-CZ"),
];

const allReadOutcomes = async () => {
  const outcomes = [];
  for (const load of readLoaders) outcomes.push(await outcomeOf<unknown>(load));
  return outcomes;
};

const allActions = () =>
  Promise.all([
    getAdministrationReservation({ identifier: "lookup-hit" }),
    cancelAdministrationReservation({
      reservationId,
      sendCancellationEmail: true,
    }),
    restoreAdministrationReservation({
      reservationId,
      acknowledgeRefundedPayment: true,
      sendRestorationEmail: true,
    }),
    settleAdministrationReservationWithdrawal({ reservationId }),
    mutateReservationAccess({ reservationId, kind: "retry-failed" }),
  ]);

const expectNoLocalEffects = () => {
  expect(localAccess.reads()).toBe(0);
  expect(localAccess.recordedActions()).toEqual([]);
  expect(localActionLog.actions()).toEqual([]);
  expect(localBuilds).toBe(0);
  expect(queueBuilds).toBe(0);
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
  queueBuilds = 0;
  updatedTags.length = 0;
  revalidatedPaths.length = 0;
  localAccess.reset();
  localActionLog.reset();
});

afterEach(async () => {
  await new Promise((resolve) => setTimeout(resolve, 0));
  process.off("unhandledRejection", recordUnhandled);
  expect(unhandled).toEqual([]);
  const logs = JSON.stringify(workspaceLogs.records());
  expect(logs).not.toContain(sessionCookie);
  expect(logs).not.toContain(otherSessionCookie);
  expect(logs).not.toContain(operator.email);
  expect(logs).not.toContain(secondOperator.email);
  workspaceLogs.reset();
});

afterAll(() => {
  AdministrationActionLog.Live = originalActionLogLive;
  AdministrationService.Live = originalAdministrationLive;
  ReservationAdministrationService.Live = originalReservationAdminLive;
  WithdrawalService.Live = originalWithdrawalLive;
  ReservationAccessAdministration.Live = originalAccessLive;
});

describe("installed reservation detail, lookup, bookings and mutations", () => {
  test("reads reservation detail, breadcrumbs, bookings and lookup from the paired API with zero local effects", async () => {
    const preview = await openReservationsPreview();

    const [
      detail,
      reservationBreadcrumb,
      bookings,
      booking,
      bookingBreadcrumb,
      lookupFound,
      lookupMissed,
    ] = await requestInstalled(preview, () =>
      Promise.all([
        loadAdministrationReservation(reservationId),
        loadAdministrationReservationBreadcrumbLabel(reservationId, "cs-CZ"),
        loadBookingsList({ date: "2026-08-12", sort: "status" }),
        loadAdministrationBooking(bookingId),
        loadAdministrationBookingBreadcrumbLabel(bookingId, "cs-CZ"),
        getAdministrationReservation({ identifier: "lookup-hit" }),
        getAdministrationReservation({ identifier: "lookup-miss" }),
      ])
    );

    expect(detail).toEqual(reservationDetail("Installed"));
    expect(reservationBreadcrumb).toBe(
      getAdministrationReservationProductTitle(
        { kind: "cowork", tier: "basic" },
        "cs-CZ"
      )
    );
    expect(bookings[0]).toEqual({
      date: "2026-08-12",
      direction: "asc",
      page: 1,
      sort: "status",
    });
    expect(bookings[1]).toEqual(bookingPage("Desk A"));
    expect(booking).toEqual(bookingDetail("Desk A"));
    expect(bookingBreadcrumb).toBe("Desk A");
    expect(lookupFound).toEqual({ data: { reservationId } });
    expect(lookupMissed).toEqual({ data: { reservationId: null } });

    expect(new Set(preview.api.forwardedCookies)).toEqual(
      new Set([sessionCookie])
    );
    expect(new Set(preview.api.calls.map(({ locale }) => locale))).toEqual(
      new Set(["cs-CZ"])
    );
    expect(preview.api.grantLookups).toHaveLength(preview.api.calls.length);
    for (const lookup of preview.api.grantLookups) {
      expect(lookup).toMatchObject({
        accountId: operator.id,
        role: "administrator",
      });
    }
    expect(preview.api.actionLog.actions()).toEqual([]);
    expect(connectionCalls).toBe(5);
    expectNoLocalEffects();
  });

  test("handles absent records, unassigned booking breadcrumbs, default booking date after connection, and invalid route IDs", async () => {
    const preview = await openReservationsPreview(own, { tableName: null });
    const originalNow = Temporal.Now.instant;
    const connectionAtNowRead: number[] = [];
    Temporal.Now.instant = () => {
      connectionAtNowRead.push(connectionCalls);
      return Temporal.Instant.from("2026-08-14T10:00:00Z");
    };

    try {
      const [
        missingDetail,
        missingResCrumb,
        emptyResDetail,
        defaultBookings,
        unassignedCrumb,
        missingBooking,
        missingBookingCrumb,
        emptyBooking,
        invalidLookup,
      ] = await requestInstalled(preview, async () => [
        await outcomeOf(() =>
          loadAdministrationReservation(missingReservationId)
        ),
        await loadAdministrationReservationBreadcrumbLabel(
          missingReservationId,
          "cs-CZ"
        ),
        await outcomeOf(() => loadAdministrationReservation("")),
        await loadBookingsList({}),
        await loadAdministrationBookingBreadcrumbLabel(bookingId, "cs-CZ"),
        await outcomeOf(() => loadAdministrationBooking(missingBookingId)),
        await loadAdministrationBookingBreadcrumbLabel(
          missingBookingId,
          "cs-CZ"
        ),
        await outcomeOf(() => loadAdministrationBooking("   ")),
        await getAdministrationReservation({ identifier: "   " }),
      ]);

      expect(missingDetail).toEqual({ kind: "not-found" });
      expect(missingResCrumb).toBeNull();
      expect(emptyResDetail).toEqual({ kind: "not-found" });
      expect(defaultBookings[0]).toEqual({
        date: "2026-08-14",
        direction: "asc",
        page: 1,
        sort: "booking",
      });
      expect(connectionAtNowRead).toEqual([4]);
      expect(unassignedCrumb).toBe(
        formatAdministrationDateTime("2026-08-12T08:00:00Z", "cs-CZ")
      );
      expect(missingBooking).toEqual({ kind: "not-found" });
      expect(missingBookingCrumb).toBeUndefined();
      expect(emptyBooking).toEqual({ kind: "not-found" });
      expect(invalidLookup).toHaveProperty("validationErrors");
    } finally {
      Temporal.Now.instant = originalNow;
    }

    expectNoLocalEffects();
  });

  test("executes cancel, restore, withdrawal settlement and access actions remotely with provenance, tag invalidation and revalidation", async () => {
    const preview = await openReservationsPreview();

    const [cancelled, restored, settled, accessed] = await requestInstalled(
      preview,
      async () => [
        await cancelAdministrationReservation({
          reservationId,
          sendCancellationEmail: true,
        }),
        await restoreAdministrationReservation({
          reservationId,
          acknowledgeRefundedPayment: false,
          sendRestorationEmail: true,
        }),
        await settleAdministrationReservationWithdrawal({ reservationId }),
        await mutateReservationAccess({
          reservationId,
          kind: "confirm-provider-credential-removed",
          providerCredentialRemoved: true,
        }),
      ]
    );

    expect(cancelled).toEqual({ data: cancelSuccess });
    expect(restored).toEqual({ data: restoreSuccess });
    expect(settled.data).toMatchObject({
      outcome: "settled",
      withdrawal: { settlement: "settled" },
    });
    expect(accessed).toEqual({ data: { grantState: "issued" } });

    const cancelCall = preview.api.calls.find(
      ({ operation }) => operation === "cancelReservation"
    );
    expect(cancelCall?.input).toMatchObject({
      reservationId,
      actor: {
        source: "admin-ui",
        administrator: { accountId: operator.id, email: operator.email },
      },
    });
    const restoreCall = preview.api.calls.find(
      ({ operation }) => operation === "restoreReservation"
    );
    expect(restoreCall?.input).toMatchObject({
      reservationId,
      actor: {
        source: "admin-ui",
        administrator: { accountId: operator.id, email: operator.email },
      },
    });

    expect(preview.api.actionLog.actions()).toHaveLength(4);
    for (const action of preview.api.actionLog.actions()) {
      expect(action.caller).toEqual({
        actor: { accountId: operator.id, email: operator.email },
        channel: { _tag: "AdminUi" },
      });
      expect(action.changedRecordId).toBe(reservationId);
    }
    expect(updatedTags).toEqual([
      "workspace-availability-reservations",
      "workspace-reservation-records",
      "workspace-reservation-records",
      "workspace-reservation-records",
    ]);
    expect(revalidatedPaths).toEqual(
      Array.from({ length: 4 }, () =>
        administrationHref("/[locale]/admin/reservations/[reservationId]", {
          reservationId,
        })
      )
    );
    expectNoLocalEffects();
  });

  test("preserves localized refusal shapes for remote reservation mutations without revalidating or leaking private messages", async () => {
    let withdrawalMode: "missing" | "unavailable" = "missing";
    const preview = await openReservationsPreview(own, {
      cancelFailure: () => "pending_payment",
      restoreFailure: () => "refund_acknowledgement_required",
      withdrawalMode: () => withdrawalMode,
      accessFailure: () => "invalid_state",
    });

    const results = await requestInstalled(preview, async () => {
      const cancel = await cancelAdministrationReservation({
        reservationId,
        sendCancellationEmail: false,
      });
      const restore = await restoreAdministrationReservation({
        reservationId,
        acknowledgeRefundedPayment: false,
        sendRestorationEmail: false,
      });
      const missingWithdrawal = await settleAdministrationReservationWithdrawal(
        { reservationId }
      );
      withdrawalMode = "unavailable";
      const unavailableWithdrawal =
        await settleAdministrationReservationWithdrawal({ reservationId });
      const access = await mutateReservationAccess({
        reservationId,
        kind: "retry-failed",
      });
      return {
        cancel,
        restore,
        missingWithdrawal,
        unavailableWithdrawal,
        access,
      };
    });

    expect(results.cancel).toEqual({
      serverError: getReservationCancellationErrorMessage(
        "pending_payment",
        "cs-CZ"
      ),
    });
    expect(results.restore).toEqual({
      serverError: getReservationRestorationErrorMessage(
        "refund_acknowledgement_required",
        "cs-CZ",
        refundedPaymentFixture
      ),
    });
    expect(results.missingWithdrawal).toEqual({
      serverError: m.administrationWithdrawalRetryNotFound(
        {},
        { locale: "cs-CZ" }
      ),
    });
    expect(results.unavailableWithdrawal).toEqual({
      serverError: m.administrationWithdrawalRetryUnavailable(
        {},
        { locale: "cs-CZ" }
      ),
    });
    expect(results.access).toEqual({
      serverError: getReservationAccessErrorMessage("invalid_state", "cs-CZ"),
    });
    expect(JSON.stringify(results)).not.toContain("Private");
    expect(updatedTags).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalEffects();
  });

  test("redirects signed-out and unverified callers on reads and refuses all actions without unhandled rejections", async () => {
    const preview = await openReservationsPreview(own, {
      getSession: async (headers) =>
        headers.get("cookie") === otherSessionCookie
          ? { user: { ...operator, emailVerified: false } }
          : null,
    });

    const path = "/cs-CZ/admin/reservations";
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
      for (const action of await requestInstalled(preview, allActions, {
        cookie,
        path,
      })) {
        expect(action).toHaveProperty("serverError");
        expect(action).not.toHaveProperty("data");
      }
    }

    for (const projection of ["input", "result"] as const) {
      expect(
        await requestInstalled(
          preview,
          () =>
            outcomeOf<unknown>(
              () =>
                loadAdministrationBookingsPage(Promise.resolve({}))[projection]
            ),
          { cookie: null, path }
        )
      ).toEqual(expectedRedirect);
    }

    expect(preview.api.calls).toEqual([]);
    expect(updatedTags).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalEffects();
  });

  test("refuses non-administrators, revoked grants, review accounts and accounts pending deletion", async () => {
    let granted = true;
    let review = false;
    let deletionRequestedAt: Date | null = null;
    const preview = await openReservationsPreview(own, {
      getSession: async () => ({ user: { ...operator, deletionRequestedAt } }),
      hasGrant: () => Effect.sync(() => granted),
      isReviewAccount: () => Effect.sync(() => review),
    });

    const expectDenied = async () => {
      preview.api.calls.length = 0;
      for (const outcome of await requestInstalled(preview, allReadOutcomes)) {
        expect(outcome).toEqual({ kind: "not-found" });
      }
      for (const action of await requestInstalled(preview, allActions)) {
        expect(action).toHaveProperty("serverError");
        expect(action).not.toHaveProperty("data");
      }
      expect(preview.api.calls).toEqual([]);
    };

    expect(
      await requestInstalled(preview, () =>
        loadAdministrationReservation(reservationId)
      )
    ).toEqual(reservationDetail("Installed"));

    granted = false;
    await expectDenied();
    granted = true;
    review = true;
    await expectDenied();
    review = false;
    deletionRequestedAt = new Date();
    await expectDenied();

    expect(updatedTags).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalEffects();
  });

  test("fails closed on backend unavailability, auth outages, unsupported RPCs, malformed payloads, and closed scopes", async () => {
    const unavailablePreview = await openReservationsPreview(own, {
      unavailable: () => true,
    });
    for (const outcome of await requestInstalled(
      unavailablePreview,
      allReadOutcomes
    )) {
      expect(outcome).toMatchObject({
        kind: "error",
        error: { _tag: "AdminReservationsUnavailable" },
      });
    }
    for (const action of await requestInstalled(
      unavailablePreview,
      allActions
    )) {
      expect(action).toHaveProperty("serverError");
      expect(action).not.toHaveProperty("data");
    }

    const authDownPreview = await openReservationsPreview(own, {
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
      serveMalformedReservationsApi(own, disposables)
    );
    expect(
      await requestInstalled(malformedPreview, () =>
        outcomeOf(() => loadAdministrationReservation(reservationId))
      )
    ).toMatchObject({
      kind: "error",
      error: { _tag: "PreviewBackendUnavailable", reason: "protocol" },
    });
    expect(
      await requestInstalled(malformedPreview, () =>
        outcomeOf(() => loadBookingsList({ date: "2026-08-12" }))
      )
    ).toMatchObject({
      kind: "error",
      error: { _tag: "PreviewBackendUnavailable", reason: "protocol" },
    });
    expect(
      await requestInstalled(malformedPreview, () =>
        getAdministrationReservation({ identifier: "lookup-hit" })
      )
    ).toEqual({
      serverError: m.administrationReservationLookupUnavailable(
        {},
        { locale: "cs-CZ" }
      ),
    });

    const partialRpcs = RpcGroup.make(
      Rpc.make("AdminReservations.notServed", { success: Schema.Void })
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
                "AdminReservations.notServed": () => Effect.void,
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
      for (const action of await requestInstalled(broken, allActions)) {
        expect(action).toHaveProperty("serverError");
        expect(action).not.toHaveProperty("data");
      }
    }

    const closingPreview = await openReservationsPreview();
    const release = Promise.withResolvers<void>();
    let lateReads: ReturnType<typeof allReadOutcomes> | undefined;
    let lateActions: ReturnType<typeof allActions> | undefined;
    const closedError = {
      kind: "error",
      error: { _tag: "PreviewBackendUnavailable", reason: "authorization" },
    };

    await requestInstalled(closingPreview, async () => {
      lateReads = release.promise.then(allReadOutcomes);
      lateActions = release.promise.then(allActions);
    });
    release.resolve();
    for (const outcome of (await lateReads) ?? []) {
      expect(outcome).toMatchObject(closedError);
    }
    for (const action of (await lateActions) ?? []) {
      expect(action).toHaveProperty("serverError");
      expect(action).not.toHaveProperty("data");
    }

    await requestInstalled(closingPreview, async () => {
      await closingPreview.close();
      for (const outcome of await allReadOutcomes()) {
        expect(outcome).toMatchObject(closedError);
      }
      for (const action of await allActions()) {
        expect(action).toHaveProperty("serverError");
        expect(action).not.toHaveProperty("data");
      }
    });

    expect(closingPreview.api.calls).toEqual([]);
    expect(updatedTags).toEqual([]);
    expect(revalidatedPaths).toEqual([]);
    expectNoLocalEffects();
  });

  test("isolates two concurrent installed preview hosts and independent grant revocation", async () => {
    let siblingGranted = true;
    const ownPreview = await openReservationsPreview(own, {
      label: "Own",
      tableName: "Own Desk",
      product: { kind: "cowork", tier: "basic" },
    });
    const siblingPreview = await openReservationsPreview(sibling, {
      label: "Sibling",
      tableName: "Sibling Desk",
      product: { kind: "meeting-room" },
      hasGrant: () => Effect.sync(() => siblingGranted),
    });

    const [ownLoaded, siblingLoaded] = await Promise.all([
      requestInstalled(ownPreview, () =>
        Promise.all([
          loadAdministrationReservationBreadcrumbLabel(reservationId, "cs-CZ"),
          loadAdministrationBookingBreadcrumbLabel(bookingId, "cs-CZ"),
        ])
      ),
      requestInstalled(siblingPreview, () =>
        Promise.all([
          loadAdministrationReservationBreadcrumbLabel(reservationId, "cs-CZ"),
          loadAdministrationBookingBreadcrumbLabel(bookingId, "cs-CZ"),
        ])
      ),
    ]);
    expect(ownLoaded).toEqual([
      getAdministrationReservationProductTitle(
        { kind: "cowork", tier: "basic" },
        "cs-CZ"
      ),
      "Own Desk",
    ]);
    expect(siblingLoaded).toEqual([
      getAdministrationReservationProductTitle(
        { kind: "meeting-room" },
        "cs-CZ"
      ),
      "Sibling Desk",
    ]);

    siblingGranted = false;
    const [ownAfter, siblingAfter] = await Promise.all([
      requestInstalled(ownPreview, () =>
        outcomeOf(() => loadAdministrationReservation(reservationId))
      ),
      requestInstalled(siblingPreview, () =>
        outcomeOf(() => loadAdministrationReservation(reservationId))
      ),
    ]);
    expect(ownAfter).toEqual({ kind: "ok", value: reservationDetail("Own") });
    expect(siblingAfter).toEqual({ kind: "not-found" });
    expectNoLocalEffects();
  });

  test("preserves per-request operator identity, provenance and locale on consecutive requests", async () => {
    const preview = await openReservationsPreview(own, {
      getSession: async (headers) => {
        const cookie = headers.get("cookie");
        if (cookie === sessionCookie) return { user: operator };
        if (cookie === otherSessionCookie) return { user: secondOperator };
        return null;
      },
    });

    await requestInstalled(
      preview,
      () =>
        cancelAdministrationReservation({
          reservationId,
          sendCancellationEmail: false,
        }),
      { cookie: sessionCookie, path: "/cs-CZ/admin/reservations" }
    );
    routeLocale = "en-US";
    await requestInstalled(
      preview,
      () =>
        cancelAdministrationReservation({
          reservationId,
          sendCancellationEmail: false,
        }),
      { cookie: otherSessionCookie, path: "/en-US/admin/reservations" }
    );

    expect(preview.api.forwardedCookies).toEqual([
      sessionCookie,
      otherSessionCookie,
    ]);
    expect(preview.api.calls.map(({ locale }) => locale)).toEqual([
      "cs-CZ",
      "en-US",
    ]);
    expect(
      preview.api.actionLog.actions().map(({ caller }) => caller.actor)
    ).toEqual([
      { accountId: operator.id, email: operator.email },
      { accountId: secondOperator.id, email: secondOperator.email },
    ]);
    expectNoLocalEffects();
  });
});

describe("reservation detail, bookings and mutations outside an installed preview", () => {
  const requestOrdinary = <A>(run: () => Promise<A>) =>
    withAmbientEnv({ WORKSPACE_ADMIN_TRANSPORT: "local" }, () =>
      requestHeaders.run(
        new Headers({
          referer: "https://deskohub.test/cs-CZ/admin/reservations",
          "x-deskohub-administration-path": "/cs-CZ/admin/reservations",
        }),
        run
      )
    );

  test("preserves local authorization, local services and local action logging", async () => {
    const [detail, booking, lookup, cancelled] = await requestOrdinary(() =>
      Promise.all([
        loadAdministrationReservation(reservationId),
        loadAdministrationBooking(bookingId),
        getAdministrationReservation({ identifier: "anything" }),
        cancelAdministrationReservation({
          reservationId,
          sendCancellationEmail: false,
        }),
      ])
    );

    expect(detail).toEqual(reservationDetail("Local"));
    expect(booking).toEqual(bookingDetail("Local Desk"));
    expect(lookup).toEqual({ data: { reservationId } });
    expect(cancelled).toEqual({ data: cancelSuccess });
    expect(localAccess.reads()).toBeGreaterThan(0);
    expect(localBuilds).toBeGreaterThan(0);
    expect(localActionLog.actions()).toHaveLength(1);

    localBuilds = 0;
    localAccess.set("not-administrator");
    for (const outcome of await requestOrdinary(allReadOutcomes)) {
      expect(outcome).toEqual({ kind: "not-found" });
    }
    for (const action of await requestOrdinary(allActions)) {
      expect(action).toHaveProperty("serverError");
      expect(action).not.toHaveProperty("data");
    }
    expect(localBuilds).toBe(0);
  });
});
