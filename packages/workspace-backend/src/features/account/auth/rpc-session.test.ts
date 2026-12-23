import { expect, test } from "bun:test";
import { CurrentAdministrationCaller } from "@deskohub/workspace-admin-api";
import { CurrentCustomerSession } from "@deskohub/workspace-customer-api";
import {
  CallerContext,
  layerCallerContextClient,
  RequireAdministrator,
  RequireCustomer,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, Schema } from "effect";
import { Rpc, RpcGroup, RpcTest } from "effect/rpc";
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

const ProtectedRpcs = RpcGroup.make(
  Rpc.make("Customer", { success: Schema.String }).middleware(RequireCustomer),
  Rpc.make("Administrator", { success: Schema.String }).middleware(
    RequireAdministrator
  )
).middleware(CallerContext);

const handlers = ProtectedRpcs.toLayer({
  Customer: () =>
    Effect.map(CurrentCustomerSession, ({ accountId }) => accountId),
  Administrator: () =>
    Effect.map(CurrentAdministrationCaller, ({ actor }) => actor.accountId),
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
  role: "customer" | "admin",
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
    RequireAdministratorLive.pipe(Layer.provide(grants))
  );
  return Effect.runPromise(
    RpcTest.makeClient(ProtectedRpcs, { flatten: true }).pipe(
      Effect.flatMap((client) =>
        role === "customer"
          ? client("Customer", undefined)
          : client("Administrator", undefined)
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
      "Administrator",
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
      "Administrator",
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
