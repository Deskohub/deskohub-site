import { expect, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposCustomerSchema,
  DotyposUnavailable,
} from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { AdministrationListSourceUnavailableError } from "@deskohub/workspace-domain/features/administration/provider-read-policy";
import {
  AdminCustomersRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import { inMemoryAdministrationActionLog } from "../../shared/testing/administration-action-log-fixtures";
import {
  capturedCloudLog,
  crash,
  crashCauses,
  databaseFailure,
  databaseFailureCauses,
  expectFailureLogged,
} from "../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { adminCustomersRpcHandlersOver } from "./admin-customers-rpc-handlers";
import { AdministrationCustomerReads } from "./administration-customer-reads.service";
import { AdministrationCustomerDirectory } from "./customer-directory.service";

const actionLog = inMemoryAdministrationActionLog();

const customerId = DotyposCustomerIdSchema.make("customer-synthetic");
const customer = Schema.decodeSync(DotyposCustomerSchema)({
  _cloudId: "cloud-synthetic",
  id: customerId,
  firstName: "Alex",
  lastName: "Example",
  email: testEmailAddress("customers-rpc"),
  points: null,
  flags: "0",
  display: true,
  deleted: false,
});

type Scenario = {
  readonly caller?: "administrator" | "customer";
  readonly found?: boolean;
  readonly failing?: "dotypos" | "export-source" | "defect";
};

const run = (
  scenario: Scenario,
  call: (
    client: Effect.Success<ReturnType<typeof makeClient>>
  ) => Effect.Effect<unknown, unknown>
) => {
  const calls: unknown[] = [];
  const log = capturedCloudLog();
  const directory = Layer.mock(AdministrationCustomerDirectory)({
    search: (query) => {
      calls.push({ search: query });
      return scenario.failing === "dotypos"
        ? Effect.fail(
            new DotyposUnavailable({
              operation: "searchCustomers",
              reason: "server",
              cause: databaseFailure(),
            })
          )
        : Effect.succeed({ kind: "matched", customers: [customer] });
    },
    find: (id) => {
      calls.push({ find: id });
      return Effect.succeed(
        scenario.found === false ? Option.none() : Option.some(customer)
      );
    },
  });
  const reads = Layer.mock(AdministrationCustomerReads)({
    listCustomers: (input) => {
      calls.push({ list: input });
      return scenario.failing === "defect"
        ? Effect.die(crash())
        : Effect.succeed({
            dateFilterUnavailable: false,
            items: [],
            page: 1,
            pageCount: 1,
            total: 0,
          });
    },
    exportCustomers: () =>
      scenario.failing === "export-source"
        ? Effect.fail(
            new AdministrationListSourceUnavailableError({
              source: "customer-details",
              cause: databaseFailure(),
            })
          )
        : Effect.succeed([]),
  });
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => ({
      user: {
        id: customerAccountIdSchema.make("synthetic-actor"),
        email: testEmailAddress("customers-rpc-actor"),
        emailVerified: true,
        name: "Synthetic administrator",
        createdAt: new Date(0),
        updatedAt: new Date(0),
        deletionRequestedAt: null,
      },
    }),
  });
  const layer = Layer.mergeAll(
    adminCustomersRpcHandlersOver(Layer.merge(directory, reads)),
    RequireAdministratorLive.pipe(
      Layer.provide(
        Layer.merge(
          Layer.mock(AccountRoleGrants)({
            has: () => Effect.succeed(scenario.caller !== "customer"),
          }),
          actionLog.layer
        )
      )
    ),
    CallerContextLive.pipe(
      Layer.provide(
        Layer.merge(
          session,
          Layer.mock(ReviewAccounts)({
            isReviewAccount: () => Effect.succeed(false),
          })
        )
      )
    ),
    layerCallerContextClient({
      correlationId: crypto.randomUUID(),
      locale: "cs-CZ",
      clientAddress: Option.none(),
      userAgent: Option.none(),
      cookie: "__Secure-better-auth.session_token=synthetic-session",
    })
  );
  return Effect.runPromise(
    makeClient().pipe(
      Effect.flatMap((client) => Effect.result(call(client))),
      Effect.scoped,
      Effect.provide(Layer.merge(layer, log.layer))
    )
  ).then((result) => ({ result, calls, lines: log.lines }));
};

const makeClient = () =>
  RpcTest.makeClient(AdminCustomersRpcs, { flatten: true });

const successOf = (result: Result.Result<unknown, unknown>) =>
  Result.isSuccess(result) ? result.success : result;

test("finds a customer and names it as its profile shows it", async () => {
  const { result } = await run({}, (client) =>
    client("AdminCustomers.getCustomer", { customerId })
  );
  expect(successOf(result)).toEqual({
    kind: "found",
    customer: {
      id: customerId,
      displayName: "Alex Example",
      hasName: true,
      lifecycle: "active",
      email: testEmailAddress("customers-rpc"),
      phone: null,
      discountGroupId: null,
    },
  });
});

test("reads a customer Dotypos doesn't know as absent", async () => {
  const { result } = await run({ found: false }, (client) =>
    client("AdminCustomers.getCustomer", { customerId })
  );
  expect(successOf(result)).toEqual({ kind: "absent" });
});

test("searches customers and describes the matches", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminCustomers.searchCustomers", { query: "alex" })
  );
  expect(successOf(result)).toMatchObject({
    kind: "matched",
    customers: [{ id: customerId, displayName: "Alex Example" }],
  });
  expect(calls).toEqual([{ search: "alex" }]);
});

test("lists customers with the requested criteria", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminCustomers.listCustomers", {
      page: 2,
      sort: "reservations",
      from: "2026-11-01",
    })
  );
  expect(successOf(result)).toMatchObject({ page: 1, total: 0 });
  expect(calls).toEqual([
    { list: { page: 2, sort: "reservations", from: "2026-11-01" } },
  ]);
});

test("reads Dotypos failures and defects as unavailable", async () => {
  for (const [failing, rpc, causes, call] of [
    [
      "dotypos",
      "AdminCustomers.searchCustomers",
      ["DotyposUnavailable", ...databaseFailureCauses],
      (client: Effect.Success<ReturnType<typeof makeClient>>) =>
        client("AdminCustomers.searchCustomers", { query: "alex" }),
    ],
    [
      "defect",
      "AdminCustomers.listCustomers",
      crashCauses,
      (client: Effect.Success<ReturnType<typeof makeClient>>) =>
        client("AdminCustomers.listCustomers", {}),
    ],
  ] as const) {
    const { result, lines } = await run({ failing }, call);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AdminCustomersUnavailable" },
    });
    expectFailureLogged(lines, {
      rpc,
      answer: "AdminCustomersUnavailable",
      causes,
    });
  }
});

test("tells an incomplete export apart from an unavailable one", async () => {
  const { result, lines } = await run({ failing: "export-source" }, (client) =>
    client("AdminCustomers.exportCustomers", {})
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AdminCustomerExportUnavailable" },
  });
  expectFailureLogged(lines, {
    rpc: "AdminCustomers.exportCustomers",
    answer: "AdminCustomerExportUnavailable",
    causes: [
      "AdministrationListSourceUnavailableError",
      ...databaseFailureCauses,
    ],
  });
});

test("refuses a caller without an administrator grant", async () => {
  const { result, calls } = await run({ caller: "customer" }, (client) =>
    client("AdminCustomers.getCustomer", { customerId })
  );
  expect(Result.isFailure(result)).toBe(true);
  expect(calls).toEqual([]);
});
