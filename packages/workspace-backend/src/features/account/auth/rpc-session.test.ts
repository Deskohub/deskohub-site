import { beforeEach, expect, test } from "bun:test";
import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import { CurrentCustomerSession } from "@deskohub/workspace-customer-api";
import {
  reportAnsweredFailure,
  reportChanged,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import {
  CallerContext,
  layerCallerContextClient,
  RequireAdministrator,
  RequireCustomer,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Match, Option, Schema } from "effect";
import { Rpc, RpcGroup, RpcTest } from "effect/rpc";
import { inMemoryAdministrationActionLog } from "../../../shared/testing/administration-action-log-fixtures";
import {
  capturedCloudLog,
  crash,
  crashCauses,
  databaseFailure,
  databaseFailureCauses,
  expectFailureLogged,
} from "../../../shared/testing/cloud-log-fixtures";
import { CallerContextLive } from "../../../workspace-rpc-handlers";
import { AccountRoleGrants } from "../../administrators/backend/account-role-grants.service";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import {
  RequireAdministratorLive,
  RequireCustomerLive,
  resolveRpcSession,
  WorkspaceSessionAuthority,
} from "./rpc-session";

class SyntheticRefusal extends Schema.TaggedError<SyntheticRefusal>()(
  "SyntheticRefusal",
  {}
) {}

const ProtectedRpcs = RpcGroup.make(
  Rpc.make("Customer", { success: Schema.String }).middleware(RequireCustomer),
  // Named as real administration RPCs, since the gate records by name.
  Rpc.make("AdminCustomers.listCustomers", {
    success: Schema.String,
  }).middleware(RequireAdministrator),
  Rpc.make("AdminAccess.revokeAdministrator", {
    payload: { accountId: Schema.String },
    success: Schema.String,
    error: SyntheticRefusal,
  }).middleware(RequireAdministrator),
  Rpc.make("Admin.unclassified", { success: Schema.String }).middleware(
    RequireAdministrator
  )
).middleware(CallerContext);

const handlers = ProtectedRpcs.toLayer({
  Customer: () =>
    Effect.map(CurrentCustomerSession, ({ accountId }) => accountId),
  "AdminCustomers.listCustomers": () =>
    Effect.map(CurrentAdministrationCaller, ({ actor }) => actor.accountId),
  "AdminAccess.revokeAdministrator": () =>
    Effect.suspend(() => {
      ranWhileRecorded.push(actionLog.actions().map(({ end }) => end));
      return changeOutcome;
    }),
  "Admin.unclassified": () => Effect.die("An unclassified RPC must not run."),
});

const actionLog = inMemoryAdministrationActionLog();
/** The recorded ends each time the change's handler ran. */
const ranWhileRecorded: unknown[] = [];
const changed = Effect.as(reportChanged(true), "changed");
let changeOutcome: Effect.Effect<string, SyntheticRefusal> = changed;

beforeEach(() => {
  actionLog.reset();
  ranWhileRecorded.length = 0;
  changeOutcome = changed;
});

const runProtected = (
  options: {
    readonly session?: boolean;
    readonly unverified?: boolean;
    readonly deleting?: boolean;
    readonly review?: boolean;
    readonly granted?: boolean;
    readonly authorityUnavailable?: boolean;
    readonly grantsUnavailable?: boolean;
    readonly reviewCrashes?: boolean;
    readonly grantsCrash?: boolean;
  },
  role: "customer" | "admin" | "admin-change" | "admin-unclassified",
  log = capturedCloudLog()
) => {
  const caller = layerCallerContextClient({
    correlationId: crypto.randomUUID(),
    locale: "cs-CZ",
    clientAddress: Option.none(),
    userAgent: Option.none(),
    cookie: "__Secure-better-auth.session_token=synthetic-session",
  });
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async ({ headers, query }) => {
      expect(headers.get("cookie")).toBe(
        "__Secure-better-auth.session_token=synthetic-session"
      );
      expect(query).toEqual({ disableRefresh: true, disableCookieCache: true });
      if (options.authorityUnavailable) throw crash();
      return options.session
        ? {
            user: {
              id: "synthetic-account",
              email: ["synthetic", "example.test"].join("@"),
              emailVerified: !options.unverified,
              name: "Synthetic customer",
              createdAt: new Date(0),
              updatedAt: new Date(0),
              deletionRequestedAt: options.deleting ? new Date(0) : null,
            },
          }
        : null;
    },
  });
  const reviewers = Layer.mock(ReviewAccounts)({
    isReviewAccount: () =>
      options.reviewCrashes
        ? Effect.die(crash())
        : Effect.succeed(options.review === true),
  });
  const grants = Layer.mock(AccountRoleGrants)({
    has: ({ accountId, role }) => {
      expect(String(accountId)).toBe("synthetic-account");
      expect(role).toBe("administrator");
      if (options.grantsCrash) return Effect.die(crash());
      return options.grantsUnavailable
        ? Effect.fail(databaseFailure())
        : Effect.succeed(options.granted === true);
    },
  });
  const middleware = Layer.mergeAll(
    CallerContextLive.pipe(Layer.provide(Layer.merge(session, reviewers))),
    RequireCustomerLive,
    RequireAdministratorLive.pipe(
      Layer.provide(Layer.merge(grants, actionLog.layer))
    )
  );
  return Effect.runPromise(
    RpcTest.makeClient(ProtectedRpcs, { flatten: true }).pipe(
      Effect.flatMap((client) =>
        Match.value(role).pipe(
          Match.when("customer", () => client("Customer", undefined)),
          Match.when("admin", () =>
            client("AdminCustomers.listCustomers", undefined)
          ),
          Match.when("admin-change", () =>
            client("AdminAccess.revokeAdministrator", {
              accountId: "removed-account",
            })
          ),
          Match.when("admin-unclassified", () =>
            client("Admin.unclassified", undefined)
          ),
          Match.exhaustive
        )
      ),
      Effect.result,
      Effect.scoped,
      Effect.provide(Layer.mergeAll(handlers, caller, middleware, log.layer))
    )
  );
};

test("resolves an authoritative cookie session for a customer RPC", async () => {
  expect(await runProtected({ session: true }, "customer")).toMatchObject({
    _tag: "Success",
    success: "synthetic-account",
  });
  expect(await runProtected({}, "customer")).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CallerUnauthenticated" },
  });
  expect(
    await runProtected({ session: true, deleting: true }, "customer")
  ).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CallerDeletionPending" },
  });
  expect(
    await runProtected({ session: true, review: true }, "customer")
  ).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CallerForbidden" },
  });
});

test("preserves unverified email for customers and denies administrator access", async () => {
  const options = { session: true, unverified: true, granted: true };
  expect(await runProtected(options, "customer")).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CallerEmailUnverified" },
  });
  expect(await runProtected(options, "admin")).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CallerUnauthenticated" },
  });
});

test.each([{ deleting: true }, { review: true }])(
  "denies a granted administrator whose account is restricted",
  async (restriction) => {
    expect(
      await runProtected(
        { session: true, granted: true, ...restriction },
        "admin"
      )
    ).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CallerForbidden" },
    });
  }
);

test("checks the active account's administrator grant on each RPC", async () => {
  expect(await runProtected({ session: true }, "admin")).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CallerForbidden" },
  });
  expect(
    await runProtected({ session: true, granted: true }, "admin")
  ).toMatchObject({
    _tag: "Success",
    success: "synthetic-account",
  });
});

test("distinguishes authority and role lookup failures from authorization decisions", async () => {
  for (const [options, role, rpc, causes] of [
    [
      { authorityUnavailable: true },
      "customer",
      "Customer",
      crashCauses.slice(1),
    ],
    [
      { session: true, grantsUnavailable: true },
      "admin",
      "AdminCustomers.listCustomers",
      databaseFailureCauses,
    ],
    [
      { session: true, reviewCrashes: true },
      "customer",
      "Customer",
      crashCauses,
    ],
    [
      { session: true, grantsCrash: true },
      "admin",
      "AdminCustomers.listCustomers",
      crashCauses,
    ],
  ] as const) {
    const log = capturedCloudLog();
    expect(await runProtected(options, role, log)).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "CallerAuthenticationUnavailable" },
    });
    expectFailureLogged(log.lines, {
      rpc,
      answer: "CallerAuthenticationUnavailable",
      causes,
    });
  }
});

const administrator = { session: true, granted: true };

test("records an administrator's change before its handler runs, and its end after", async () => {
  expect(await runProtected(administrator, "admin-change")).toMatchObject({
    _tag: "Success",
    success: "changed",
  });

  // The row was there, without an end, when the handler ran.
  expect(ranWhileRecorded).toEqual([[undefined]]);
  expect(actionLog.actions()).toEqual([
    {
      operation: "administrators.revokeAdministrator",
      changedRecordId: "removed-account",
      caller: {
        actor: expect.objectContaining({ accountId: "synthetic-account" }),
        channel: { _tag: "AdminUi" },
      },
      end: { outcome: "succeeded" },
    },
  ]);
});

test("records how a change that didn't succeed ended", async () => {
  changeOutcome = Effect.fail(new SyntheticRefusal());
  await runProtected(administrator, "admin-change");
  changeOutcome = reportAnsweredFailure("OperationConflict").pipe(
    Effect.as("answered")
  );
  await runProtected(administrator, "admin-change");

  expect(actionLog.actions().map(({ end }) => end)).toEqual([
    { outcome: "failed", failure: "SyntheticRefusal" },
    { outcome: "failed", failure: "OperationConflict" },
  ]);
});

test("records a change that had nothing to do, and one that doesn't say what it did", async () => {
  changeOutcome = Effect.as(reportChanged(false), "unchanged");
  await runProtected(administrator, "admin-change");
  changeOutcome = Effect.succeed("silent");
  const silent = await runProtected(administrator, "admin-change");

  // The silent one keeps its answer, but its record never reads as a success.
  expect(silent).toMatchObject({ _tag: "Success", success: "silent" });
  expect(actionLog.actions().map(({ end }) => end)).toEqual([
    { outcome: "replayed" },
    undefined,
  ]);
});

test("refuses a change it can't record, without running it", async () => {
  actionLog.refuse(true);

  expect(await runProtected(administrator, "admin-change")).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CallerAuthenticationUnavailable" },
  });
  expect(ranWhileRecorded).toEqual([]);
});

test("runs a read without a record", async () => {
  actionLog.refuse(true);

  expect(await runProtected(administrator, "admin")).toMatchObject({
    _tag: "Success",
  });
  expect(actionLog.actions()).toEqual([]);
});

test("refuses an administrator RPC nobody classified", async () => {
  expect(await runProtected(administrator, "admin-unclassified")).toMatchObject(
    {
      _tag: "Failure",
      failure: { _tag: "CallerAuthenticationUnavailable" },
    }
  );
});

test("records nothing for a caller the gate refuses", async () => {
  await runProtected({ session: true }, "admin-change");

  expect(actionLog.actions()).toEqual([]);
  expect(ranWhileRecorded).toEqual([]);
});

test("logs a session it can't read for lack of its services", async () => {
  const log = capturedCloudLog();
  const failure = await Effect.runPromise(
    resolveRpcSession(
      "__Secure-better-auth.session_token=synthetic-session",
      Option.none(),
      Option.none()
    ).pipe(Effect.flip, Effect.provide(log.layer))
  );
  expect(failure).toMatchObject({ _tag: "CallerAuthenticationUnavailable" });
  expect(log.lines).toHaveLength(1);
  expect(JSON.parse(log.lines[0] ?? "")).toMatchObject({
    severity: "ERROR",
    details: [{ sessionAuthority: false, reviewAccounts: false }],
  });
});
