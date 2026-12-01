import "@/shared/testing/workspace-test-env";

import { afterAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { DotyposCustomerIdSchema } from "@deskohub/dotypos";
import { AdminCustomersUnavailable } from "@deskohub/workspace-rpc";
import { Effect, Layer } from "effect";
import { mockAdministrationActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

const request = await mockAdministrationActionRequest({
  administrator: "customers-rpc-operator",
  referer: "https://deskohub.test/en-US/admin/customers",
});

// Remote reads never build the local services.
const localLayer = mock(() => Effect.die("local transport not expected"));
const { AdministrationService } = await import("./administration.service");
const originalAdministration = AdministrationService.Live;
AdministrationService.Live = Layer.effect(
  AdministrationService,
  Effect.suspend(localLayer)
);
const { AdministrationCustomerDirectory } = await import(
  "./customer-directory.service"
);
const originalDirectory = AdministrationCustomerDirectory.Live;
AdministrationCustomerDirectory.Live = Layer.effect(
  AdministrationCustomerDirectory,
  Effect.suspend(localLayer)
);

const previewModule = await import(
  "@/shared/rpc/workspace-backend-preview.server"
);
mock.module("@/shared/rpc/workspace-backend-preview.server", () => ({
  ...previewModule,
  administrationBackend: Effect.succeed({
    transport: "rpc",
    preview: undefined,
  }),
}));

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type CustomersClient = Pick<
  RpcClient,
  | "listAdministrationCustomers"
  | "searchAdministrationCustomers"
  | "getAdministrationCustomer"
  | "getAdministrationCustomerActivity"
  | "getAdministrationCustomerReservationActivity"
  | "listAdministrationCustomerReservations"
>;

const remoteCalls: unknown[] = [];
let remoteResult: Effect.Effect<unknown, unknown> = Effect.die("unset");
const answer =
  (name: string) => (payload: Readonly<Record<string, string | number>>) => {
    remoteCalls.push({ name, payload });
    return remoteResult;
  };
const remote = mock(
  (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: CustomersClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      listAdministrationCustomers: answer("listAdministrationCustomers"),
      searchAdministrationCustomers: answer("searchAdministrationCustomers"),
      getAdministrationCustomer: answer("getAdministrationCustomer"),
      getAdministrationCustomerActivity: answer(
        "getAdministrationCustomerActivity"
      ),
      getAdministrationCustomerReservationActivity: answer(
        "getAdministrationCustomerReservationActivity"
      ),
      listAdministrationCustomerReservations: answer(
        "listAdministrationCustomerReservations"
      ),
    })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const {
  loadAdministrationCustomer,
  loadAdministrationCustomerReservationActivity,
  loadAdministrationCustomerReservations,
  loadAdministrationCustomersPage,
} = await import("./page-data.server");
const { searchAdministrationCustomers } = await import("./actions");

const customerId = DotyposCustomerIdSchema.make("customer-remote");
const customer = {
  id: customerId,
  displayName: "Remote Customer",
  hasName: true,
  lifecycle: "active",
  email: null,
  phone: null,
} as const;

afterAll(() => {
  AdministrationService.Live = originalAdministration;
  AdministrationCustomerDirectory.Live = originalDirectory;
});

beforeEach(() => {
  request.reset();
  remoteCalls.length = 0;
  localLayer.mockClear();
});

describe("customer administration over the Workspace backend", () => {
  test("lists customers remotely with the parsed list criteria", async () => {
    const page = {
      dateFilterUnavailable: false,
      items: [
        {
          customer,
          customerId,
          marketingConsent: "active",
          reservationCount: 2,
          lastActivityAt: "2026-11-01T10:00:00.000Z",
        },
      ],
      page: 2,
      pageCount: 2,
      total: 25,
    };
    remoteResult = Effect.succeed(page);

    const { result } = loadAdministrationCustomersPage(
      Promise.resolve({ page: "2", sort: "reservations" })
    );
    expect(await result).toEqual(page);
    expect(remoteCalls).toEqual([
      {
        name: "listAdministrationCustomers",
        payload: { direction: "desc", page: 2, sort: "reservations" },
      },
    ]);
    expect(localLayer).not.toHaveBeenCalled();
  });

  test("finds a customer remotely and names it as the backend did", async () => {
    remoteResult = Effect.succeed({
      kind: "found",
      customer: { ...customer, discountGroupId: null },
    });

    expect(await loadAdministrationCustomer(customerId)).toEqual({
      kind: "found",
      customer: { ...customer, discountGroupId: null },
    });
    expect(remoteCalls).toEqual([
      { name: "getAdministrationCustomer", payload: { customerId } },
    ]);
  });

  test("reads an absent customer remotely as absent", async () => {
    remoteResult = Effect.succeed({ kind: "absent" });

    expect(
      await loadAdministrationCustomer(
        DotyposCustomerIdSchema.make("customer-absent")
      )
    ).toEqual({ kind: "absent" });
  });

  test("reads a failing remote lookup as unavailable", async () => {
    remoteResult = Effect.fail(new AdminCustomersUnavailable());

    expect(
      await loadAdministrationCustomer(
        DotyposCustomerIdSchema.make("customer-failing")
      )
    ).toEqual({ kind: "unavailable" });
  });

  test("reads a customer's reservations and activity remotely", async () => {
    const reservations = { items: [], page: 1, pageCount: 1, total: 0 };
    remoteResult = Effect.succeed(reservations);
    expect(
      await loadAdministrationCustomerReservations(
        customerId,
        Promise.resolve({ reservationsPage: "3" })
      )
    ).toEqual(reservations);

    const activity = { from: "2025-11-02", to: "2026-11-01", dates: null };
    remoteResult = Effect.succeed(activity);
    expect(
      await loadAdministrationCustomerReservationActivity(customerId)
    ).toEqual(activity);

    expect(remoteCalls).toEqual([
      {
        name: "listAdministrationCustomerReservations",
        payload: { customerId, page: 3 },
      },
      {
        name: "getAdministrationCustomerReservationActivity",
        payload: { customerId },
      },
    ]);
    expect(localLayer).not.toHaveBeenCalled();
  });

  test("searches customers remotely", async () => {
    remoteResult = Effect.succeed({ kind: "matched", customers: [customer] });

    expect(await searchAdministrationCustomers({ query: "remote" })).toEqual({
      data: { kind: "matched", customers: [customer] },
    });
    expect(remoteCalls).toEqual([
      { name: "searchAdministrationCustomers", payload: { query: "remote" } },
    ]);
    expect(localLayer).not.toHaveBeenCalled();
  });

  test("never calls the backend for a non-administrator", async () => {
    request.access.set("not-administrator");

    expect(
      await searchAdministrationCustomers({ query: "remote" })
    ).toHaveProperty("serverError");
    expect(remoteCalls).toHaveLength(0);
  });
});
