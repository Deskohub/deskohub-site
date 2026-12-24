import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { customerAccountIdSchema } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  nameChangedRecord,
  reportChanged,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import {
  AdministratorRosterRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option, type Result } from "effect";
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
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { AdministratorRosterRpcHandlersOver } from "./administrator-roster-rpc-handlers";
import { AccountRoleGrants } from "./backend/account-role-grants.service";
import {
  AdministratorAccountNotFoundError,
  AdministratorRoster,
  AdministratorSelfRevocationError,
} from "./backend/administrator-roster.service";

const actionLog = inMemoryAdministrationActionLog();

const actorEmail = testEmailAddress("roster-rpc-actor");
const grantedEmail = testEmailAddress("roster-rpc-granted");
const actorId = customerAccountIdSchema.make("synthetic-actor");
const otherId = customerAccountIdSchema.make("synthetic-other");

const rosterList = (rpc: string) => {
  if (rpc === "listFailing") return Effect.fail(databaseFailure());
  if (rpc === "listDefect") return Effect.die(crash());
  return Effect.succeed([
    {
      accountId: actorId,
      email: actorEmail,
      grantedBy: null,
      grantedAt: Temporal.Instant.from("2026-11-01T10:00:00Z"),
    },
  ]);
};

type Calls = { grantActor?: string; revokeActor?: string };

const runRoster = (
  rpc:
    | "list"
    | "grant"
    | "revoke"
    | "grantMissing"
    | "grantFailing"
    | "revokeSelf"
    | "listFailing"
    | "listDefect",
  granted = true
) => {
  const calls: Calls = {};
  const log = capturedCloudLog();
  const roster = Layer.mock(AdministratorRoster)({
    list: rosterList(rpc),
    grant: ({ email, actor }) => {
      calls.grantActor = actor.accountId;
      if (rpc === "grantFailing") return Effect.fail(databaseFailure());
      return rpc === "grantMissing"
        ? Effect.fail(
            new AdministratorAccountNotFoundError({ message: "missing" })
          )
        : // The roster finds the account by its email and names it.
          nameChangedRecord(otherId).pipe(
            Effect.andThen(reportChanged(true)),
            Effect.as({ changed: true, email })
          );
    },
    revoke: ({ accountId, actor }) => {
      calls.revokeActor = actor.accountId;
      return accountId === actor.accountId
        ? Effect.fail(new AdministratorSelfRevocationError({ message: "self" }))
        : Effect.as(reportChanged(true), { changed: true });
    },
  });
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => ({
      user: {
        id: actorId,
        email: actorEmail,
        emailVerified: true,
        name: "Synthetic administrator",
        createdAt: new Date(0),
        updatedAt: new Date(0),
        deletionRequestedAt: null,
      },
    }),
  });
  const reviewers = Layer.mock(ReviewAccounts)({
    isReviewAccount: () => Effect.succeed(false),
  });
  const grants = Layer.mock(AccountRoleGrants)({
    has: () => Effect.succeed(granted),
  });
  const caller = layerCallerContextClient({
    correlationId: crypto.randomUUID(),
    locale: "cs-CZ",
    clientAddress: Option.none(),
    userAgent: Option.none(),
    cookie: "__Secure-better-auth.session_token=synthetic-session",
  });
  const layer = Layer.mergeAll(
    AdministratorRosterRpcHandlersOver.pipe(Layer.provide(roster)),
    RequireAdministratorLive.pipe(
      Layer.provide(Layer.merge(grants, actionLog.layer))
    ),
    CallerContextLive.pipe(Layer.provide(Layer.merge(session, reviewers))),
    caller
  );
  return Effect.runPromise(
    RpcTest.makeClient(AdministratorRosterRpcs, { flatten: true }).pipe(
      Effect.flatMap(
        (client): Effect.Effect<Result.Result<unknown, unknown>> => {
          switch (rpc) {
            case "grant":
            case "grantMissing":
            case "grantFailing":
              return Effect.result(
                client("AdminAccess.grantAdministrator", {
                  email: grantedEmail,
                })
              );
            case "revoke":
              return Effect.result(
                client("AdminAccess.revokeAdministrator", {
                  accountId: otherId,
                })
              );
            case "revokeSelf":
              return Effect.result(
                client("AdminAccess.revokeAdministrator", {
                  accountId: actorId,
                })
              );
            default:
              return Effect.result(
                client("AdminAccess.listAdministrators", undefined)
              );
          }
        }
      ),
      Effect.scoped,
      Effect.provide(Layer.merge(layer, log.layer))
    )
  ).then((result) => ({ result, calls, lines: log.lines }));
};

test("lists the roster with instants on the wire", async () => {
  const { result } = await runRoster("list");
  expect(result).toMatchObject({
    _tag: "Success",
    success: [
      {
        accountId: actorId,
        email: actorEmail,
        grantedBy: null,
        grantedAt: "2026-11-01T10:00:00Z",
      },
    ],
  });
});

test("grants and revokes as the administrator the gate admitted", async () => {
  const granted = await runRoster("grant");
  expect(granted.result).toMatchObject({
    _tag: "Success",
    success: {
      result: { changed: true, email: grantedEmail },
      invalidated: [],
    },
  });
  expect(granted.calls.grantActor).toBe(actorId);

  const revoked = await runRoster("revoke");
  expect(revoked.result).toMatchObject({
    _tag: "Success",
    success: { result: { changed: true }, invalidated: [] },
  });
  expect(revoked.calls.revokeActor).toBe(actorId);
});

test("records whose administrator role a grant or a revocation changed", async () => {
  actionLog.reset();
  await runRoster("grant");
  await runRoster("revoke");

  expect(actionLog.actions()).toMatchObject([
    {
      operation: "administrators.grantAdministrator",
      changedRecordId: otherId,
      end: { outcome: "succeeded" },
    },
    {
      operation: "administrators.revokeAdministrator",
      changedRecordId: otherId,
      end: { outcome: "succeeded" },
    },
  ]);
  expect(JSON.stringify(actionLog.actions())).not.toContain(grantedEmail);
});

test("answers refusals with their typed errors", async () => {
  expect((await runRoster("grantMissing")).result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AdministratorAccountNotFound" },
  });
  expect((await runRoster("revokeSelf")).result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AdministratorSelfRevocation" },
  });
});

test("reads storage failures and defects as an unavailable roster", async () => {
  for (const [scenario, rpc, causes] of [
    ["listFailing", "AdminAccess.listAdministrators", databaseFailureCauses],
    ["listDefect", "AdminAccess.listAdministrators", crashCauses],
    ["grantFailing", "AdminAccess.grantAdministrator", databaseFailureCauses],
  ] as const) {
    const { result, lines } = await runRoster(scenario);
    expect(result).toMatchObject({
      _tag: "Failure",
      failure: { _tag: "AdministratorRosterUnavailable" },
    });
    expectFailureLogged(lines, {
      rpc,
      answer: "AdministratorRosterUnavailable",
      causes,
    });
  }
});

test("refuses a caller without an administrator grant", async () => {
  const { result, calls } = await runRoster("grant", false);
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CallerForbidden" },
  });
  expect(calls.grantActor).toBeUndefined();
});
