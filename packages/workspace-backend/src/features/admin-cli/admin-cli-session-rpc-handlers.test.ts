import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CliAuthenticationCode,
  CliSessionId,
} from "@deskohub/workspace-admin-api";
import type { CliApprovalRequest } from "@deskohub/workspace-rpc";
import {
  AdminCliSessionRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { inMemoryAdministrationActionLog } from "../../shared/testing/administration-action-log-fixtures";
import {
  capturedCloudLog,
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
import { AdminCliSessionHandlers } from "./admin-cli-session-rpc-handlers";
import {
  CliApprovalUnavailableError,
  CliAuthentication,
} from "./cli-authentication.service";

const actionLog = inMemoryAdministrationActionLog();

const administratorEmail = testEmailAddress("admin-cli-rpc");
const code = CliAuthenticationCode.make("a".repeat(43));
const sessionId = CliSessionId.make("01900000-0000-7000-8000-000000000001");

const pendingRequest: CliApprovalRequest = {
  id: "01900000-0000-7000-8000-000000000002",
  clientName: "Synthetic laptop",
  cliVersion: "1.0.0",
  buildTarget: "linux-arm64",
  createdAt: "2026-11-29T10:00:00.000Z",
  expiresAt: "2026-11-29T10:05:00.000Z",
  state: "pending",
};

type Calls = { owners: Array<string>; approvers: Array<string> };

const authenticationMock = (calls: Calls, failing: boolean) =>
  Layer.mock(CliAuthentication)({
    inspectApproval: () =>
      failing ? Effect.fail(databaseFailure()) : Effect.succeed(pendingRequest),
    approve: ({ approvedBy }) => {
      calls.approvers.push(approvedBy.accountId);
      return failing
        ? Effect.fail(
            new CliApprovalUnavailableError({
              message: "This authentication request is invalid or has expired.",
            })
          )
        : Effect.succeed({ ...pendingRequest, state: "approved" as const });
    },
    listSessions: (owner) => {
      calls.owners.push(owner);
      return failing ? Effect.fail(databaseFailure()) : Effect.succeed([]);
    },
    revoke: ({ owner }) => {
      calls.owners.push(owner);
      return failing ? Effect.fail(databaseFailure()) : Effect.succeed(true);
    },
    renameSession: ({ owner }) => {
      calls.owners.push(owner);
      return Effect.succeed(false);
    },
  });

const makeClient = RpcTest.makeClient(AdminCliSessionRpcs, { flatten: true });

const run = (
  options: { readonly granted: boolean; readonly failing?: boolean },
  call: (
    client: Effect.Success<typeof makeClient>
  ) => Effect.Effect<unknown, unknown>
) => {
  const calls: Calls = { owners: [], approvers: [] };
  const log = capturedCloudLog();
  const caller = layerCallerContextClient({
    correlationId: crypto.randomUUID(),
    locale: "cs-CZ",
    clientAddress: Option.none(),
    userAgent: Option.none(),
    cookie: "__Secure-better-auth.session_token=synthetic-session",
  });
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => ({
      user: {
        id: "synthetic-admin",
        email: administratorEmail,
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
    has: () => Effect.succeed(options.granted),
  });
  const layer = Layer.mergeAll(
    AdminCliSessionHandlers.pipe(
      Layer.provide(authenticationMock(calls, options.failing === true))
    ),
    caller,
    CallerContextLive.pipe(Layer.provide(Layer.merge(session, reviewers))),
    RequireAdministratorLive.pipe(
      Layer.provide(Layer.merge(grants, actionLog.layer))
    )
  );
  return Effect.runPromise(
    makeClient.pipe(
      Effect.flatMap(call),
      Effect.result,
      Effect.scoped,
      Effect.provide(Layer.merge(layer, log.layer))
    )
  ).then((result) => ({ result, calls, lines: log.lines }));
};

test("describes the approval for the signed-in administrator", async () => {
  const { result } = await run({ granted: true }, (client) =>
    client("AdminCli.describeApproval", { code })
  );
  expect(result).toMatchObject({
    _tag: "Success",
    success: { administratorEmail, request: pendingRequest },
  });
});

test("approves as the gated administrator, not a payload field", async () => {
  const { result, calls } = await run({ granted: true }, (client) =>
    client("AdminCli.approveAuthentication", {
      code,
      sessionLifetime: { _tag: "Never" },
    })
  );
  expect(result).toMatchObject({
    _tag: "Success",
    success: { result: { state: "approved" }, invalidated: [] },
  });
  expect(calls.approvers).toEqual(["synthetic-admin"]);
});

test("refuses an unavailable approval with a typed refusal", async () => {
  const { result, lines } = await run(
    { granted: true, failing: true },
    (client) =>
      client("AdminCli.approveAuthentication", {
        code,
        sessionLifetime: { _tag: "Duration", amount: 2, unit: "days" },
      })
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CliApprovalUnavailable" },
  });
  expect(lines).toEqual([]);
});

test("scopes sessions to the administrator and reports storage failures", async () => {
  const listed = await run({ granted: true }, (client) =>
    client("AdminCli.listSessions", undefined)
  );
  expect(listed.result).toMatchObject({
    _tag: "Success",
    success: { administratorEmail, sessions: [] },
  });
  const revoked = await run({ granted: true }, (client) =>
    client("AdminCli.revokeSession", { sessionId })
  );
  expect(revoked.result).toMatchObject({
    _tag: "Success",
    success: { result: { revoked: true } },
  });
  const renamed = await run({ granted: true }, (client) =>
    client("AdminCli.renameSession", { sessionId, clientName: "Renamed" })
  );
  expect(renamed.result).toMatchObject({
    _tag: "Success",
    success: { result: { renamed: false } },
  });
  expect([
    ...listed.calls.owners,
    ...revoked.calls.owners,
    ...renamed.calls.owners,
  ]).toEqual(["synthetic-admin", "synthetic-admin", "synthetic-admin"]);
  const failed = await run({ granted: true, failing: true }, (client) =>
    client("AdminCli.revokeSession", { sessionId })
  );
  expect(failed.result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "AdminCliUnavailable" },
  });
  expectFailureLogged(failed.lines, {
    rpc: "AdminCli.revokeSession",
    answer: "AdminCliUnavailable",
    causes: databaseFailureCauses,
  });
});

test("refuses an account without the administrator grant", async () => {
  const { result, calls } = await run({ granted: false }, (client) =>
    client("AdminCli.listSessions", undefined)
  );
  expect(result).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "CallerForbidden" },
  });
  expect(calls.owners).toEqual([]);
});
