import { expect, test } from "bun:test";
import { DotyposCustomerIdSchema, DotyposService } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import {
  AdminPassChangeRequest,
  AdminPassesRpcs,
  AdminReservationPassLinksRequest,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Result, Schema } from "effect";
import { RpcTest } from "effect/rpc";
import { WorkspaceDatabase } from "../../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import {
  makeRecordingWorkspaceDatabase,
  makeTestDatabaseClient,
} from "../../../db/recording-database.test-utils";
import { validTaskPublicationFor } from "../../../shared/preview-host-markers.test-utils";
import { runtimeFor } from "../../../shared/preview-runtime.test-utils";
import { inMemoryAdministrationActionLog } from "../../../shared/testing/administration-action-log-fixtures";
import {
  capturedCloudLog,
  crash,
  crashCauses,
  expectFailureLogged,
  expectNothingPersonal,
} from "../../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../../workspace-rpc-handlers";
import {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "../../account/auth/rpc-session";
import { AdministrationCustomerDirectory } from "../../administration/customer-directory.service";
import { AccountRoleGrants } from "../../administrators/backend/account-role-grants.service";
import { GoogleCalendarWorkspaceLimitationsService } from "../../reservation/backend/google-calendar-workspace-limitations.service";
import { WorkspaceReservationRepository } from "../../reservation/backend/workspace-reservation.repository";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import { CoworkPassesReleaseGate } from "../backend/cowork-passes-release-gate";
import { adminPassesRpcHandlersOver } from "./admin-passes-rpc-handlers";
import { PassReservationCanceller } from "./pass-reservation-canceller";
import { PassWithdrawalAdministration } from "./pass-withdrawal-administration.service";
import { PassWithdrawalNotFoundError } from "./pass-withdrawals";

const actionLog = inMemoryAdministrationActionLog();

const passId = orderIdSchema.make("00000000-0000-4000-8000-000000000001");
const customerId = DotyposCustomerIdSchema.make("customer-synthetic");
const reservationId = workspaceReservationIdSchema.make(
  "reservation-synthetic"
);

const makeClient = () => RpcTest.makeClient(AdminPassesRpcs, { flatten: true });

// Any database read dies, as a broken connection would.
const brokenDatabase = Layer.effect(
  WorkspaceDatabase,
  Effect.map(
    makeTestDatabaseClient(Effect.die(crash())),
    WorkspaceDatabase.make
  )
);

const run = (
  caller: "administrator" | "customer",
  call: (
    client: Effect.Success<ReturnType<typeof makeClient>>
  ) => Effect.Effect<unknown, unknown>,
  {
    passesReleased = true,
    database = brokenDatabase,
    installed = false,
    retryWithdrawal = () => Effect.die(crash()),
  }: {
    readonly passesReleased?: boolean;
    readonly installed?: boolean;
    readonly database?: Layer.Layer<WorkspaceDatabase>;
    readonly retryWithdrawal?: PassWithdrawalAdministration["Service"]["retry"];
  } = {}
) => {
  actionLog.reset();
  const release = CoworkPassesReleaseGate.fromDecision(passesReleased);
  const sources = Layer.merge(
    Layer.mock(AdministrationCustomerDirectory)({}),
    Layer.mock(DotyposService)({})
  );
  const changes = Layer.mergeAll(
    release,
    Layer.mock(DotyposService)({}),
    Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
    Layer.mock(GoogleCalendarWorkspaceLimitationsService)({}),
    Layer.mock(WorkspaceReservationRepository)({}),
    Layer.mock(PassReservationCanceller)({})
  );
  const withdrawals = Layer.mock(PassWithdrawalAdministration)({
    retry: retryWithdrawal,
  });
  const log = capturedCloudLog();
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => ({
      user: {
        id: customerAccountIdSchema.make("synthetic-actor"),
        email: testEmailAddress("passes-rpc-actor"),
        emailVerified: true,
        name: "Synthetic administrator",
        createdAt: new Date(0),
        updatedAt: new Date(0),
        deletionRequestedAt: null,
      },
    }),
  });
  const layer = Layer.mergeAll(
    adminPassesRpcHandlersOver(release, sources, changes, withdrawals).pipe(
      Layer.provide(
        installed
          ? Layer.merge(
              database,
              validTaskPublicationFor(runtimeFor(1878), "api")
            )
          : database
      )
    ),
    RequireAdministratorLive.pipe(
      Layer.provide(
        Layer.merge(
          Layer.mock(AccountRoleGrants)({
            has: () => Effect.succeed(caller === "administrator"),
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
  ).then((result) => ({
    result,
    // The database client notes each query before it runs.
    lines: log.lines.filter(
      (line) => JSON.parse(line).event !== "database_query"
    ),
    allLines: log.lines,
    recorded: actionLog.actions().map(({ operation, changedRecordId }) => ({
      operation,
      changedRecordId,
    })),
  }));
};

test("checks access to pass views without loading the held-changes inbox", async () => {
  for (const passesReleased of [true, false]) {
    const { result } = await run(
      "administrator",
      (client) => client("AdminPasses.getAvailability", undefined),
      { passesReleased }
    );
    expect(result).toEqual(Result.succeed(passesReleased));
  }
  const { result } = await run("customer", (client) =>
    client("AdminPasses.getAvailability", undefined)
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CallerForbidden" },
  });
});

test("staff can still see held changes when pass views are closed", async () => {
  const database = await makeRecordingWorkspaceDatabase();
  database.setRows([[[0]], []]);
  const { result } = await run(
    "administrator",
    (client) => client("AdminPasses.listHeldChanges", undefined),
    { passesReleased: false, database: database.layer, installed: true }
  );
  expect(result).toEqual(Result.succeed({ total: 0, changes: [] }));
});

test("reads no reservation links for no reservations", async () => {
  const { result } = await run("administrator", (client) =>
    client("AdminPasses.listReservationPassLinks", { reservationIds: [] })
  );
  expect(result).toEqual(Result.succeed([]));
});

type PassClient = Effect.Success<ReturnType<typeof makeClient>>;
const passViews = [
  [
    "AdminPasses.listPasses",
    (client: PassClient) =>
      client("AdminPasses.listPasses", { query: "synthetic" }),
  ],
  [
    "AdminPasses.getPass",
    (client: PassClient) => client("AdminPasses.getPass", { passId }),
  ],
  [
    "AdminPasses.listCustomerPasses",
    (client: PassClient) =>
      client("AdminPasses.listCustomerPasses", { customerId }),
  ],
  [
    "AdminPasses.listReservationPassLinks",
    (client: PassClient) =>
      client("AdminPasses.listReservationPassLinks", {
        reservationIds: [reservationId],
      }),
  ],
] as const;

test("closed preview views refuse direct staff reads before a pass query", async () => {
  const database = await makeRecordingWorkspaceDatabase();
  for (const [rpc, call] of passViews) {
    const { result } = await run("administrator", call, {
      passesReleased: false,
      database: database.layer,
      installed: true,
    });
    expect(result, rpc).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AdminPassesUnavailable" },
    });
    expect(database.statements, rpc).toEqual([]);
  }
  const { result } = await run(
    "administrator",
    (client) =>
      client("AdminPasses.listReservationPassLinks", { reservationIds: [] }),
    { passesReleased: true, database: database.layer, installed: true }
  );
  expect(result).toEqual(Result.succeed([]));
});

test("reads storage failures as the passes being unavailable", async () => {
  type Client = PassClient;
  for (const [rpc, call] of [
    ...passViews,
    [
      "AdminPasses.listHeldChanges",
      (client: Client) => client("AdminPasses.listHeldChanges", undefined),
    ],
    [
      "AdminPasses.listUnreleased",
      (client: Client) => client("AdminPasses.listUnreleased", undefined),
    ],
    [
      "AdminPasses.listHeldWithdrawals",
      (client: Client) => client("AdminPasses.listHeldWithdrawals", undefined),
    ],
    [
      "AdminPasses.retryWithdrawal",
      (client: Client) => client("AdminPasses.retryWithdrawal", { passId }),
    ],
  ] as const) {
    const { result, lines, allLines } = await run("administrator", call);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AdminPassesUnavailable" },
    });
    expectFailureLogged(lines, {
      rpc,
      answer: "AdminPassesUnavailable",
      causes: crashCauses,
    });
    expectNothingPersonal(allLines);
  }
});

const cancellation = {
  locale: "cs-CZ",
  requestId: "00000000-0000-4000-8000-000000000002",
  reason: "Synthetic cancellation",
  change: {
    _tag: "cancel",
    passId,
    expectedValidUntil: "2026-12-31",
    refundValue: 0,
    sendCancellationEmail: false,
  },
} as const;

test("refuses a pass change while passes are unreleased, as a missing pass", async () => {
  const { result } = await run(
    "administrator",
    (client) =>
      Schema.decodeUnknownEffect(AdminPassChangeRequest)(cancellation).pipe(
        Effect.flatMap((payload) => client("AdminPasses.changePass", payload))
      ),
    { passesReleased: false }
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AdminPassChangeRefused", reason: "not-found" },
  });
});

test("reads a pass change storage failure as the passes being unavailable", async () => {
  const { result, lines, allLines } = await run("administrator", (client) =>
    Schema.decodeUnknownEffect(AdminPassChangeRequest)(cancellation).pipe(
      Effect.flatMap((payload) => client("AdminPasses.changePass", payload))
    )
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AdminPassesUnavailable" },
  });
  expectFailureLogged(lines, {
    rpc: "AdminPasses.changePass",
    answer: "AdminPassesUnavailable",
    causes: crashCauses,
  });
  expectNothingPersonal(allLines);
});

test("refuses a pass change from a caller without an administrator grant", async () => {
  const { result } = await run("customer", (client) =>
    Schema.decodeUnknownEffect(AdminPassChangeRequest)(cancellation).pipe(
      Effect.flatMap((payload) => client("AdminPasses.changePass", payload))
    )
  );
  expect(result).toMatchObject({ _tag: "Failure" });
  expect(result).not.toMatchObject({
    failure: { _tag: "AdminPassChangeRefused" },
  });
});

const heldWithdrawal: Effect.Success<
  ReturnType<PassWithdrawalAdministration["Service"]["retry"]>
>["withdrawal"] = {
  passId,
  product: "unlimited",
  submittedAt: "2026-12-01T08:00:00Z",
  refundAmount: { value: 450_000, currency: "CZK", exponent: 2 },
  settlement: "needs_attention",
  steps: [],
  isHeldUp: true,
  blocker: null,
  days: [
    {
      date: plainDateStringSchema.make("2026-12-10"),
      reason: "two-bookings",
      bookedOn: [],
    },
  ],
  givenAwayDays: [],
};

test("retries a pass withdrawal and records who asked for it", async () => {
  const { result, recorded } = await run(
    "administrator",
    (client) => client("AdminPasses.retryWithdrawal", { passId }),
    {
      retryWithdrawal: () =>
        Effect.succeed({ outcome: "failed", withdrawal: heldWithdrawal }),
    }
  );
  expect(result).toEqual(
    Result.succeed({
      result: { outcome: "failed", withdrawal: heldWithdrawal },
      invalidated: [],
    })
  );
  expect(recorded).toEqual([
    {
      operation: "administration.retryPassWithdrawal",
      changedRecordId: passId,
    },
  ]);
});

test("answers a retry of a pass without a withdrawal as not found", async () => {
  const { result } = await run(
    "administrator",
    (client) => client("AdminPasses.retryWithdrawal", { passId }),
    { retryWithdrawal: () => Effect.fail(new PassWithdrawalNotFoundError()) }
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AdminPassWithdrawalNotFound" },
  });
});

test("refuses a withdrawal retry from a caller without an administrator grant", async () => {
  const { result, recorded } = await run("customer", (client) =>
    client("AdminPasses.retryWithdrawal", { passId })
  );
  expect(Result.isFailure(result)).toBe(true);
  expect(recorded).toEqual([]);
});

test("refuses a caller without an administrator grant", async () => {
  const { result } = await run("customer", (client) =>
    client("AdminPasses.getPass", { passId })
  );
  expect(Result.isFailure(result)).toBe(true);
});

test("bounds one batch of reservation links", () => {
  const batch = (length: number) =>
    Schema.decodeUnknownOption(AdminReservationPassLinksRequest)({
      reservationIds: Array.from({ length }, () => reservationId),
    });
  expect(Option.isSome(batch(500))).toBe(true);
  expect(Option.isNone(batch(501))).toBe(true);
});
