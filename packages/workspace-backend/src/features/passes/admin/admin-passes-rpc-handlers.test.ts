import { expect, test } from "bun:test";
import { DotyposCustomerIdSchema, DotyposService } from "@deskohub/dotypos";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import { orderIdSchema } from "@deskohub/workspace-domain/features/order/order";
import { workspaceReservationIdSchema } from "@deskohub/workspace-domain/features/reservation/persistence-contracts";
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
import { inMemoryAdministrationActionLog } from "../../../shared/testing/administration-action-log-fixtures";
import {
  capturedCloudLog,
  crash,
  crashCauses,
  expectFailureLogged,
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

const actionLog = inMemoryAdministrationActionLog();

const passId = orderIdSchema.make("00000000-0000-4000-8000-000000000001");
const customerId = DotyposCustomerIdSchema.make("customer-synthetic");
const reservationId = workspaceReservationIdSchema.make(
  "reservation-synthetic"
);

const makeClient = () => RpcTest.makeClient(AdminPassesRpcs, { flatten: true });

const run = (
  caller: "administrator" | "customer",
  call: (
    client: Effect.Success<ReturnType<typeof makeClient>>
  ) => Effect.Effect<unknown, unknown>,
  passesReleased = true
) => {
  // Any database read dies, as a broken connection would.
  const database = Layer.succeed(WorkspaceDatabase, {
    get db(): never {
      throw crash();
    },
    transaction: () => Effect.die(crash()),
  });
  const sources = Layer.merge(
    Layer.mock(AdministrationCustomerDirectory)({}),
    Layer.mock(DotyposService)({})
  );
  const changes = Layer.mergeAll(
    CoworkPassesReleaseGate.fromDecision(passesReleased),
    Layer.mock(DotyposService)({}),
    Layer.mock(WorkspaceDatabaseAdvisoryLock)({}),
    Layer.mock(GoogleCalendarWorkspaceLimitationsService)({}),
    Layer.mock(WorkspaceReservationRepository)({}),
    Layer.mock(PassReservationCanceller)({})
  );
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
    adminPassesRpcHandlersOver(sources, changes).pipe(Layer.provide(database)),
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
  ).then((result) => ({ result, lines: log.lines }));
};

test("reads no reservation links for no reservations", async () => {
  const { result } = await run("administrator", (client) =>
    client("AdminPasses.listReservationPassLinks", { reservationIds: [] })
  );
  expect(result).toEqual(Result.succeed([]));
});

test("reads storage failures as the passes being unavailable", async () => {
  type Client = Effect.Success<ReturnType<typeof makeClient>>;
  for (const [rpc, call] of [
    [
      "AdminPasses.listPasses",
      (client: Client) =>
        client("AdminPasses.listPasses", { query: "synthetic" }),
    ],
    [
      "AdminPasses.getPass",
      (client: Client) => client("AdminPasses.getPass", { passId }),
    ],
    [
      "AdminPasses.listCustomerPasses",
      (client: Client) =>
        client("AdminPasses.listCustomerPasses", { customerId }),
    ],
    [
      "AdminPasses.listReservationPassLinks",
      (client: Client) =>
        client("AdminPasses.listReservationPassLinks", {
          reservationIds: [reservationId],
        }),
    ],
  ] as const) {
    const { result, lines } = await run("administrator", call);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AdminPassesUnavailable" },
    });
    expectFailureLogged(lines, {
      rpc,
      answer: "AdminPassesUnavailable",
      causes: crashCauses,
    });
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
    false
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AdminPassChangeRefused", reason: "not-found" },
  });
});

test("reads a pass change storage failure as the passes being unavailable", async () => {
  const { result, lines } = await run("administrator", (client) =>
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
