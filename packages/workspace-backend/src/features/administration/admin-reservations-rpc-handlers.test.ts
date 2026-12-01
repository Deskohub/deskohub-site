import { expect, test } from "bun:test";
import { DotyposUnavailable } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { AdministrationListSourceUnavailableError } from "@deskohub/workspace-domain/features/administration/provider-read-policy";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import {
  AdminReservationsRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer, Option, Result } from "effect";
import { RpcTest } from "effect/rpc";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../account/auth/rpc-session";
import { AccountRoleGrants } from "../administrators/backend/account-role-grants.service";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import {
  adminReservationsRpcHandlersOver,
  postHogHistoryConfig,
} from "./admin-reservations-rpc-handlers";
import { AdministrationReservationReads } from "./administration-reservation-reads.service";
import { PostHogHistoryRuntimeConfig } from "./posthog-reservation-history";

const reservationId = workspaceReservationIdSchema.make(
  "reservation-synthetic"
);

type Scenario = {
  readonly caller?: "administrator" | "customer";
  readonly failing?: "dotypos" | "export-source" | "defect";
};

const run = (
  scenario: Scenario,
  call: (
    client: Effect.Success<ReturnType<typeof makeClient>>
  ) => Effect.Effect<unknown, unknown>
) => {
  const calls: unknown[] = [];
  const reads = Layer.mock(AdministrationReservationReads)({
    listReservations: (input) => {
      calls.push({ list: input });
      return scenario.failing === "defect"
        ? Effect.die(new Error("Synthetic defect"))
        : Effect.succeed({
            items: [],
            page: 1,
            pageCount: 1,
            total: 0,
            dateFilterUnavailable: false,
            dateSortUnavailable: true,
          });
    },
    countReservationsNeedingRefund: () =>
      scenario.failing === "dotypos"
        ? Effect.die(
            new DotyposUnavailable({
              operation: "listReservations",
              reason: "server",
            })
          )
        : Effect.succeed(3),
    loadReservation: (id) => {
      calls.push({ load: id });
      return Effect.succeed(null);
    },
    findReservationId: (identifier) => {
      calls.push({ find: identifier });
      return Effect.succeed(reservationId);
    },
    exportReservations: () =>
      scenario.failing === "export-source"
        ? Effect.fail(
            new AdministrationListSourceUnavailableError({
              source: "booking-details",
              cause: "synthetic",
            })
          )
        : Effect.succeed([]),
  });
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => ({
      user: {
        id: customerAccountIdSchema.make("synthetic-actor"),
        email: testEmailAddress("reservations-rpc-actor"),
        emailVerified: true,
        name: "Synthetic administrator",
        createdAt: new Date(0),
        updatedAt: new Date(0),
        deletionRequestedAt: null,
      },
    }),
  });
  const layer = Layer.mergeAll(
    adminReservationsRpcHandlersOver(reads),
    RequireAdministratorLive.pipe(
      Layer.provide(
        Layer.mock(AccountRoleGrants)({
          has: () => Effect.succeed(scenario.caller !== "customer"),
        })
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
      Effect.provide(layer)
    )
  ).then((result) => ({ result, calls }));
};

const makeClient = () =>
  RpcTest.makeClient(AdminReservationsRpcs, { flatten: true });

const successOf = (result: Result.Result<unknown, unknown>) =>
  Result.isSuccess(result) ? result.success : result;

test("lists reservations with the requested criteria and flags", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminReservations.listReservations", {
      page: 2,
      status: "needs_attention",
      includePassDays: true,
    })
  );
  expect(successOf(result)).toMatchObject({
    total: 0,
    dateSortUnavailable: true,
  });
  expect(calls).toEqual([
    { list: { page: 2, status: "needs_attention", includePassDays: true } },
  ]);
});

test("answers an unknown reservation as null", async () => {
  const { result, calls } = await run({}, (client) =>
    client("AdminReservations.getReservation", { reservationId })
  );
  expect(successOf(result)).toBeNull();
  expect(calls).toEqual([{ load: reservationId }]);
});

test("finds a reservation by an administrator's identifier", async () => {
  const { result } = await run({}, (client) =>
    client("AdminReservations.findReservationId", { identifier: "ABC123" })
  );
  expect(successOf(result)).toBe(reservationId);
});

test("counts reservations awaiting refund work", async () => {
  const { result } = await run({}, (client) =>
    client("AdminReservations.countReservationsNeedingRefund", undefined)
  );
  expect(successOf(result)).toBe(3);
});

test("reads Dotypos failures and defects as unavailable", async () => {
  for (const [failing, call] of [
    [
      "dotypos",
      (client: Effect.Success<ReturnType<typeof makeClient>>) =>
        client("AdminReservations.countReservationsNeedingRefund", undefined),
    ],
    [
      "defect",
      (client: Effect.Success<ReturnType<typeof makeClient>>) =>
        client("AdminReservations.listReservations", {}),
    ],
  ] as const) {
    expect((await run({ failing }, call)).result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AdminReservationsUnavailable" },
    });
  }
});

test("tells an incomplete export apart from an unavailable one", async () => {
  const { result } = await run({ failing: "export-source" }, (client) =>
    client("AdminReservations.exportReservations", {})
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AdminReservationExportUnavailable" },
  });
});

test("refuses a caller without an administrator grant", async () => {
  const { result, calls } = await run({ caller: "customer" }, (client) =>
    client("AdminReservations.getReservation", { reservationId })
  );
  expect(Result.isFailure(result)).toBe(true);
  expect(calls).toEqual([]);
});

const historyEnvironment = (env: Record<string, string>) =>
  Effect.runPromise(
    Effect.map(
      PostHogHistoryRuntimeConfig,
      (config) => config.environment
    ).pipe(
      Effect.provide(postHogHistoryConfig),
      Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnvRecord(env)))
    )
  );

test("queries PostHog history under the stage the container serves", async () => {
  expect(
    await historyEnvironment({
      WORKSPACE_DEPLOYMENT_STAGE: "production",
      POSTHOG_API_KEY: "synthetic-key",
    })
  ).toBe("production");
  expect(await historyEnvironment({ VERCEL_ENV: "preview" })).toBe("preview");
  expect(await historyEnvironment({})).toBe("development");
});
