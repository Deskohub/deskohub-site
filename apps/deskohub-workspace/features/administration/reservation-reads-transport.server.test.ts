import "@/shared/polyfills/temporal";
import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposReservationIdSchema,
} from "@deskohub/dotypos";
import {
  AdminReservationListRequest,
  AdminReservationsUnavailable,
  BackendUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Exit, Layer } from "effect";
import { workspaceReservationIdSchema } from "@/features/reservation/persistence-contracts";
import {
  type AdministrationOverview,
  type AdministrationOverviewSource,
  type AdministrationReservationActivity,
  AdministrationService,
} from "./administration.service";

const requestContext = await import(
  "@/shared/backend/workspace-request-context"
);
let requestHeaders = new Headers();
mock.module("@/shared/backend/workspace-request-context", () => ({
  ...requestContext,
  currentRequestHeaders: Effect.sync(() => requestHeaders),
}));

let transport: "local" | "rpc" = "rpc";
const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  administrationBackend: Effect.sync(() => ({
    transport,
    preview: undefined,
  })),
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type ReservationReadsClient = Pick<
  RpcClient,
  | "getAdministrationOverview"
  | "getAdministrationReservationOverview"
  | "countAdministrationReservationsNeedingAttention"
  | "countAdministrationReservationsNeedingRefund"
  | "getAdministrationReservationActivity"
  | "listAdministrationReservations"
  | "getAdministrationReservation"
  | "getAdministrationReservationProduct"
  | "findAdministrationReservationId"
  | "listAdministrationBookings"
  | "getAdministrationBooking"
  | "getAdministrationBookingBreadcrumb"
>;

const remoteCalls: Array<{
  readonly name: string;
  readonly payload?: unknown;
}> = [];
const rpcInvocations: Array<{
  readonly locale: string;
  readonly cookie: string | undefined;
  readonly policy: string | undefined;
}> = [];
let remoteOverview: Effect.Effect<
  AdministrationOverview,
  AdminReservationsUnavailable | BackendUnavailable
> = Effect.die("unset");
let remoteReservationOverview: Effect.Effect<
  Omit<AdministrationOverview, "uniqueCustomers" | "newCustomers">,
  AdminReservationsUnavailable | BackendUnavailable
> = Effect.die("unset");
let remoteAttention: Effect.Effect<
  number,
  AdminReservationsUnavailable | BackendUnavailable
> = Effect.die("unset");
let remoteRefunds: Effect.Effect<
  number,
  AdminReservationsUnavailable | BackendUnavailable
> = Effect.die("unset");
let remoteActivity: Effect.Effect<
  AdministrationReservationActivity,
  AdminReservationsUnavailable | BackendUnavailable
> = Effect.die("unset");
let remoteList: Effect.Effect<
  Awaited<
    ReturnType<
      typeof import("./page-data.server").loadAdministrationReservationsPage
    >["result"]
  >,
  AdminReservationsUnavailable | BackendUnavailable
> = Effect.die("unset");

const fakeClient: ReservationReadsClient = {
  getAdministrationOverview: () => {
    remoteCalls.push({ name: "getAdministrationOverview" });
    return remoteOverview;
  },
  getAdministrationReservationOverview: () => {
    remoteCalls.push({ name: "getAdministrationReservationOverview" });
    return remoteReservationOverview;
  },
  countAdministrationReservationsNeedingAttention: () => {
    remoteCalls.push({
      name: "countAdministrationReservationsNeedingAttention",
    });
    return remoteAttention;
  },
  countAdministrationReservationsNeedingRefund: () => {
    remoteCalls.push({ name: "countAdministrationReservationsNeedingRefund" });
    return remoteRefunds;
  },
  getAdministrationReservationActivity: () => {
    remoteCalls.push({ name: "getAdministrationReservationActivity" });
    return remoteActivity;
  },
  listAdministrationReservations: (
    payload: typeof AdminReservationListRequest.Type
  ) => {
    const validated = AdminReservationListRequest.make(payload);
    remoteCalls.push({
      name: "listAdministrationReservations",
      payload: validated,
    });
    return remoteList;
  },
  getAdministrationReservation: (payload) => {
    remoteCalls.push({ name: "getAdministrationReservation", payload });
    return Effect.succeed(null);
  },
  getAdministrationReservationProduct: (payload) => {
    remoteCalls.push({ name: "getAdministrationReservationProduct", payload });
    return Effect.succeed({ kind: "meeting-room" as const });
  },
  findAdministrationReservationId: (payload) => {
    remoteCalls.push({ name: "findAdministrationReservationId", payload });
    return Effect.succeed(reservationId);
  },
  listAdministrationBookings: (payload) => {
    remoteCalls.push({ name: "listAdministrationBookings", payload });
    return Effect.succeed({ items: [], page: 1, pageCount: 1, total: 0 });
  },
  getAdministrationBooking: (payload) => {
    remoteCalls.push({ name: "getAdministrationBooking", payload });
    return Effect.succeed(null);
  },
  getAdministrationBookingBreadcrumb: (payload) => {
    remoteCalls.push({ name: "getAdministrationBookingBreadcrumb", payload });
    return Effect.succeed({
      startsAt: "2026-08-11T09:00:00Z",
      tableName: "Desk 1",
    });
  },
};

const withWorkspaceRpcClientMock = mock(
  (
    caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: ReservationReadsClient) => Effect.Effect<unknown, unknown>,
    policy?: Parameters<typeof rpcModule.withWorkspaceRpcClient>[3]
  ) => {
    rpcInvocations.push({
      locale: caller.locale,
      cookie: caller.cookie,
      policy,
    });
    return run(fakeClient);
  }
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: withWorkspaceRpcClientMock,
}));

const customerId = DotyposCustomerIdSchema.make("customer-transport-synthetic");
const reservationId = workspaceReservationIdSchema.make(
  "01980000-0000-7000-8000-000000000001"
);

const ranges = {
  today: { from: "2026-08-11", to: "2026-08-11" },
  upcoming: { from: "2026-08-12", to: "2026-09-10" },
  lastSevenDays: { from: "2026-08-05", to: "2026-08-11" },
};

const overviewSourceFixture: AdministrationOverviewSource = {
  currentDate: Temporal.PlainDate.from("2026-08-11"),
  ranges,
  reservations: { kind: "unavailable" },
  rows: [],
};

const reservationOverviewFixture = {
  ranges,
  today: { completed: 0, unavailable: true, value: 0 },
  upcoming: { completed: 0, unavailable: true, value: 0 },
  lastSevenDays: { completed: 0, unavailable: true, value: 0 },
};

const overviewFixture: AdministrationOverview = {
  ...reservationOverviewFixture,
  uniqueCustomers: {
    customers: [
      {
        customerId,
        customer: {
          id: customerId,
          displayName: "Synthetic Customer",
          hasName: true,
          lifecycle: "active",
          email: null,
          phone: null,
        },
      },
    ],
    unavailable: false,
    value: 1,
  },
  newCustomers: { customers: [], unavailable: false, value: 0 },
};

const activityFixture: AdministrationReservationActivity = {
  from: "2026-05-01",
  to: "2026-08-11",
  dates: [{ date: "2026-08-11", count: 4 }],
};

const reservationPageFixture = {
  items: [
    {
      id: reservationId,
      dotyposReservationId: null,
      customerId,
      customer: null,
      liveDetailsAvailable: false,
      startsAt: null,
      endsAt: null,
      setupStartsAt: null,
      date: null,
      type: "cowork" as const,
      product: { kind: "cowork" as const, tier: "basic" as const },
      typeLabel: "Cowork Basic",
      purpose: null,
      status: {
        group: "in_progress" as const,
        code: "awaiting_payment" as const,
        label: "Awaiting payment",
      },
      statusNote: null,
      statusNoteCode: null,
      createdAt: "2026-08-11T09:00:00Z",
      latestPayment: null,
      updatedAt: "2026-08-11T09:00:00Z",
    },
  ],
  page: 2,
  pageCount: 3,
  total: 49,
  dateFilterUnavailable: false,
  dateSortUnavailable: false,
};

let localLayerBuilds = 0;
const localCalls: Array<{ readonly name: string; readonly input?: unknown }> =
  [];
const originalLive = AdministrationService.Live;
const unused = (..._args: readonly unknown[]) => Effect.die("unused");
AdministrationService.Live = Layer.effect(
  AdministrationService,
  Effect.sync(() => {
    localLayerBuilds += 1;
    return {
      loadOverviewSource: unused,
      loadOverview: (loaded) => {
        localCalls.push({ name: "loadOverview", input: loaded });
        return Effect.succeed(overviewFixture);
      },
      countReservationsNeedingAttention: () => {
        localCalls.push({ name: "countReservationsNeedingAttention" });
        return Effect.succeed(3);
      },
      countReservationsNeedingRefund: () => {
        localCalls.push({ name: "countReservationsNeedingRefund" });
        return Effect.succeed(2);
      },
      loadReservationActivity: () => {
        localCalls.push({ name: "loadReservationActivity" });
        return Effect.succeed(activityFixture);
      },
      listReservations: (input) => {
        localCalls.push({ name: "listReservations", input });
        return Effect.succeed(reservationPageFixture);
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
  countAdministrationReservationsNeedingStaff,
  countAdministrationReservationsNeedingStaffRemote,
  findAdministrationReservationIdRemote,
  listAdministrationBookingsRemote,
  listAdministrationReservations,
  listAdministrationReservationsRemote,
  loadAdministrationBookingBreadcrumbRemote,
  loadAdministrationBookingDetailRemote,
  loadAdministrationReservationDetailRemote,
  loadAdministrationReservationProductRemote,
  readAdministrationOverview,
  readAdministrationOverviewRemote,
  readAdministrationReservationActivity,
  readAdministrationReservationActivityRemote,
  readAdministrationReservationOverview,
  readAdministrationReservationOverviewRemote,
} = await import("./reservation-reads-transport.server");

afterAll(() => {
  AdministrationService.Live = originalLive;
});

beforeEach(() => {
  transport = "rpc";
  requestHeaders = new Headers({
    cookie:
      "__Secure-better-auth.session_token=synthetic-token; unrelated=ignored",
  });
  remoteCalls.length = 0;
  rpcInvocations.length = 0;
  localCalls.length = 0;
  localLayerBuilds = 0;
  withWorkspaceRpcClientMock.mockClear();
  remoteOverview = Effect.succeed(overviewFixture);
  remoteReservationOverview = Effect.succeed(reservationOverviewFixture);
  remoteAttention = Effect.succeed(5);
  remoteRefunds = Effect.succeed(1);
  remoteActivity = Effect.succeed(activityFixture);
  remoteList = Effect.succeed(reservationPageFixture);
});

describe("reservation reads transport", () => {
  test("reads overview, attention, activity, and reservation list locally without RPC", async () => {
    transport = "local";
    let sourceEvaluations = 0;
    const source = Effect.sync(() => {
      sourceEvaluations += 1;
      return overviewSourceFixture;
    });

    expect(
      await Effect.runPromise(readAdministrationOverview("en-US", source))
    ).toEqual(overviewFixture);
    expect(
      await Effect.runPromise(
        readAdministrationReservationOverview("en-US", source)
      )
    ).toEqual(reservationOverviewFixture);
    expect(
      await Effect.runPromise(
        countAdministrationReservationsNeedingStaff("en-US")
      )
    ).toEqual({ attention: 3, refunds: 2 });
    expect(
      await Effect.runPromise(readAdministrationReservationActivity("en-US"))
    ).toEqual(activityFixture);
    expect(
      await Effect.runPromise(
        listAdministrationReservations("en-US", {
          page: 2,
          sort: "created",
          direction: "desc",
          includePassDays: true,
        })
      )
    ).toEqual(reservationPageFixture);

    expect(sourceEvaluations).toBe(2);
    expect(localCalls.map(({ name }) => name)).toEqual([
      "loadOverview",
      "countReservationsNeedingAttention",
      "countReservationsNeedingRefund",
      "loadReservationActivity",
      "listReservations",
    ]);
    expect(localCalls[4]?.input).toEqual({
      page: 2,
      sort: "created",
      direction: "desc",
      includePassDays: true,
    });
    expect(withWorkspaceRpcClientMock).not.toHaveBeenCalled();
  });

  test("routes ordinary manual RPC reads through the shared typed remotes without evaluating local source or building local service", async () => {
    let sourceEvaluations = 0;
    const source = Effect.sync(() => {
      sourceEvaluations += 1;
      return overviewSourceFixture;
    });

    expect(
      await Effect.runPromise(readAdministrationOverview("cs-CZ", source))
    ).toEqual(overviewFixture);
    expect(
      await Effect.runPromise(
        readAdministrationReservationOverview("cs-CZ", source)
      )
    ).toEqual(reservationOverviewFixture);
    expect(
      await Effect.runPromise(
        countAdministrationReservationsNeedingStaff("cs-CZ")
      )
    ).toEqual({ attention: 5, refunds: 1 });
    expect(
      await Effect.runPromise(readAdministrationReservationActivity("cs-CZ"))
    ).toEqual(activityFixture);
    expect(
      await Effect.runPromise(
        listAdministrationReservations("cs-CZ", {
          customerId,
          direction: "asc",
          from: "2026-08-01",
          page: 2,
          sort: "date",
          status: "needs_attention",
          to: "2026-08-31",
          type: "cowork",
        })
      )
    ).toEqual(reservationPageFixture);

    expect(sourceEvaluations).toBe(0);
    expect(localLayerBuilds).toBe(0);
    expect(localCalls).toEqual([]);
    expect(remoteCalls).toEqual([
      { name: "getAdministrationOverview" },
      { name: "getAdministrationReservationOverview" },
      { name: "countAdministrationReservationsNeedingAttention" },
      { name: "countAdministrationReservationsNeedingRefund" },
      { name: "getAdministrationReservationActivity" },
      {
        name: "listAdministrationReservations",
        payload: {
          customerId,
          direction: "asc",
          from: "2026-08-01",
          page: 2,
          sort: "date",
          status: "needs_attention",
          to: "2026-08-31",
          type: "cowork",
        },
      },
    ]);
    expect(rpcInvocations).toEqual(
      Array.from({ length: 5 }, () => ({
        locale: "cs-CZ",
        cookie: "__Secure-better-auth.session_token=synthetic-token",
        policy: "protected-reservation",
      }))
    );
  });

  test("propagates remote backend failures faithfully without falling back to local service", async () => {
    remoteOverview = Effect.fail(new AdminReservationsUnavailable());
    remoteAttention = Effect.fail(
      new BackendUnavailable({ reason: "protocol" })
    );
    remoteList = Effect.fail(new AdminReservationsUnavailable());

    const overviewExit = await Effect.runPromiseExit(
      readAdministrationOverview("en-US", Effect.die("source must not run"))
    );
    const attentionExit = await Effect.runPromiseExit(
      countAdministrationReservationsNeedingStaff("en-US")
    );
    const listExit = await Effect.runPromiseExit(
      listAdministrationReservations("en-US", { page: 1 })
    );

    expect(overviewExit).toMatchObject(
      Exit.fail({ _tag: "AdminReservationsUnavailable" })
    );
    expect(attentionExit).toMatchObject(
      Exit.fail({ _tag: "BackendUnavailable", reason: "protocol" })
    );
    expect(listExit).toMatchObject(
      Exit.fail({ _tag: "AdminReservationsUnavailable" })
    );
    expect(localLayerBuilds).toBe(0);
  });

  test("exports reusable typed remote callbacks matching the administration backend client contract", async () => {
    const { withAdministrationBackend } = await import(
      "@/shared/rpc/administration-transport.server"
    );

    expect(
      await Effect.runPromise(
        withAdministrationBackend("en-US", readAdministrationOverviewRemote)
      )
    ).toEqual(overviewFixture);
    expect(
      await Effect.runPromise(
        withAdministrationBackend(
          "en-US",
          readAdministrationReservationOverviewRemote
        )
      )
    ).toEqual(reservationOverviewFixture);
    expect(
      await Effect.runPromise(
        withAdministrationBackend(
          "en-US",
          countAdministrationReservationsNeedingStaffRemote
        )
      )
    ).toEqual({ attention: 5, refunds: 1 });
    expect(
      await Effect.runPromise(
        withAdministrationBackend(
          "en-US",
          readAdministrationReservationActivityRemote
        )
      )
    ).toEqual(activityFixture);
    expect(
      await Effect.runPromise(
        withAdministrationBackend(
          "en-US",
          listAdministrationReservationsRemote({ page: 2 })
        )
      )
    ).toEqual(reservationPageFixture);

    const bookingId = DotyposReservationIdSchema.make("booking-transport-1");
    expect(
      await Effect.runPromise(
        withAdministrationBackend(
          "en-US",
          loadAdministrationReservationDetailRemote(reservationId)
        )
      )
    ).toBeNull();
    expect(
      await Effect.runPromise(
        withAdministrationBackend(
          "en-US",
          loadAdministrationReservationProductRemote(reservationId)
        )
      )
    ).toEqual({ kind: "meeting-room" });
    expect(
      await Effect.runPromise(
        withAdministrationBackend(
          "en-US",
          findAdministrationReservationIdRemote("lookup-id")
        )
      )
    ).toBe(reservationId);
    expect(
      await Effect.runPromise(
        withAdministrationBackend(
          "en-US",
          listAdministrationBookingsRemote({ date: "2026-08-11" })
        )
      )
    ).toEqual({ items: [], page: 1, pageCount: 1, total: 0 });
    expect(
      await Effect.runPromise(
        withAdministrationBackend(
          "en-US",
          loadAdministrationBookingDetailRemote(bookingId)
        )
      )
    ).toBeNull();
    expect(
      await Effect.runPromise(
        withAdministrationBackend(
          "en-US",
          loadAdministrationBookingBreadcrumbRemote(bookingId)
        )
      )
    ).toEqual({ startsAt: "2026-08-11T09:00:00Z", tableName: "Desk 1" });
  });
});
