import "@/shared/testing/workspace-test-env";

import { afterAll, afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  CliAuthenticationCode,
  CliSessionId,
} from "@deskohub/workspace-admin-api";
import {
  type CliApprovalRequest,
  CliApprovalUnavailable,
} from "@deskohub/workspace-rpc";
import { Effect, Schema } from "effect";
import { mockAdministrationActionRequest } from "@/shared/testing/workspace-action-request.test-utils";

// The transport reads these per call, after the environment validated on
// import; a container host classifies rpc.
const rpcSettings = {
  WORKSPACE_ADMIN_TRANSPORT: "rpc",
  WORKSPACE_RUNTIME_HOST: "container",
  WORKSPACE_DEPLOYMENT_STAGE: "development",
};
const environment = Object.fromEntries(
  Object.keys(rpcSettings).map((name) => [name, process.env[name]])
);
afterAll(() => {
  for (const [name, value] of Object.entries(environment)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
});

const { access } = await mockAdministrationActionRequest({
  administrator: `cli-transport-${crypto.randomUUID()}`,
  referer: null,
});
const revalidatedPaths: string[] = [];
mock.module("@/features/i18n/server/revalidate-localized-path", () => ({
  revalidateLocalizedPath: (path: string) => {
    revalidatedPaths.push(path);
  },
}));
mock.module("next/root-params", () => ({ locale: async () => "cs-CZ" }));

const code = CliAuthenticationCode.make("b".repeat(43));
const sessionId = CliSessionId.make("01900000-0000-7000-8000-000000000003");
const request: CliApprovalRequest = {
  id: "01900000-0000-7000-8000-000000000004",
  clientName: "Synthetic laptop",
  cliVersion: "1.0.0",
  buildTarget: "linux-arm64",
  createdAt: "2026-11-29T10:00:00.000Z",
  expiresAt: "2026-11-29T10:05:00.000Z",
  state: "pending",
};

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type AdminCliClient = Pick<
  RpcClient,
  | "describeCliApproval"
  | "approveCliAuthentication"
  | "listCliSessions"
  | "revokeCliSession"
  | "renameCliSession"
>;

const describeApproval = mock<AdminCliClient["describeCliApproval"]>(() =>
  Effect.succeed({ administratorEmail: access.administrator.email, request })
);
const approve = mock<AdminCliClient["approveCliAuthentication"]>(() =>
  Effect.succeed({ result: { ...request, state: "approved" }, invalidated: [] })
);
const listSessions = mock<AdminCliClient["listCliSessions"]>(() =>
  Effect.succeed({
    administratorEmail: access.administrator.email,
    sessions: [],
  })
);
const revoke = mock<AdminCliClient["revokeCliSession"]>(() =>
  Effect.succeed({ result: { revoked: true }, invalidated: [] })
);
const rename = mock<AdminCliClient["renameCliSession"]>(() =>
  Effect.succeed({ result: { renamed: true }, invalidated: [] })
);
const remote = mock(
  (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: AdminCliClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      describeCliApproval: describeApproval,
      approveCliAuthentication: approve,
      listCliSessions: listSessions,
      revokeCliSession: revoke,
      renameCliSession: rename,
    })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const { approveCliAuthentication, renameCliSession, revokeCliSession } =
  await import("./actions");
const { loadCliAuthenticationApproval, loadCliSessions } = await import(
  "./page-data.server"
);

Object.assign(process.env, rpcSettings);

const Redirect = Schema.Struct({ digest: Schema.String });

const digestOf = async (invoke: () => Promise<unknown>) => {
  const cause = await invoke().then(
    () => null,
    Schema.decodeUnknownSync(Redirect)
  );
  return cause?.digest;
};

const formData = (values: Record<string, string>) => {
  const data = new FormData();
  for (const [key, value] of Object.entries(values)) data.set(key, value);
  return data;
};

beforeEach(() => {
  for (const fn of [describeApproval, approve, listSessions, revoke, rename]) {
    fn.mockClear();
  }
  remote.mockClear();
});
afterEach(() => {
  access.set("administrator");
  revalidatedPaths.length = 0;
});

test("loads the approval from the backend with the code in the payload", async () => {
  expect(await loadCliAuthenticationApproval(code)).toEqual({
    administratorEmail: access.administrator.email,
    request,
  });
  expect(describeApproval).toHaveBeenCalledWith({ code });
});

test("skips the backend for a malformed code", async () => {
  expect(await loadCliAuthenticationApproval("not a code")).toBeNull();
  expect(remote).not.toHaveBeenCalled();
});

test("loads the administrator's sessions from the backend", async () => {
  expect(await loadCliSessions()).toEqual({
    administratorEmail: access.administrator.email,
    sessions: [],
  });
  expect(listSessions).toHaveBeenCalledTimes(1);
});

test("approves through the backend and shows the outcome", async () => {
  const digest = await digestOf(() =>
    approveCliAuthentication(formData({ code, neverExpire: "on" }))
  );
  expect(digest).toContain("result=approved");
  expect(approve).toHaveBeenCalledWith({
    code,
    sessionLifetime: { _tag: "Never" },
  });
});

test("shows an error when the backend refuses the approval", async () => {
  approve.mockImplementationOnce(() =>
    Effect.fail(
      new CliApprovalUnavailable({
        message: "expired",
      })
    )
  );
  const digest = await digestOf(() =>
    approveCliAuthentication(
      formData({ code, lifetimeAmount: "2", lifetimeUnit: "days" })
    )
  );
  expect(digest).toContain("result=error");
});

test("revokes and renames through the backend and revalidates here", async () => {
  const digest = await digestOf(() =>
    revokeCliSession(formData({ sessionId }))
  );
  expect(digest).toContain("result=revoked");
  expect(revoke).toHaveBeenCalledWith({ sessionId });
  expect(revalidatedPaths).toEqual(["/admin/cli/sessions"]);

  const renamed = await renameCliSession({ sessionId, clientName: "Renamed" });
  expect(renamed?.data).toHaveProperty("notice");
  expect(rename).toHaveBeenCalledWith({ sessionId, clientName: "Renamed" });
});

test("never reaches the backend for an account without the grant", async () => {
  access.set("not-administrator");
  await loadCliSessions().catch(() => undefined);
  await renameCliSession({ sessionId, clientName: "Renamed" });
  expect(remote).not.toHaveBeenCalled();
});
