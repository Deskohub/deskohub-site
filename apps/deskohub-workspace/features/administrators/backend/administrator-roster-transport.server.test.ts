import "@/shared/testing/workspace-test-env";

import { expect, mock, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministratorAccountNotFound,
  AdministratorRosterUnavailable,
  AdministratorSelfRevocation,
} from "@deskohub/workspace-rpc";
import { ConfigProvider, Effect, Layer } from "effect";
import { customerAccountIdSchema } from "@/features/account/customer-account";
import { CurrentWorkspaceRequestHeaders } from "@/shared/backend/workspace-request-context";

const rpcModule = await import("@/shared/rpc/workspace-rpc-client.server");
type RpcClient = Effect.Success<
  ReturnType<typeof import("@deskohub/workspace-rpc").makeWorkspaceRpcClient>
>;
type RosterClient = Pick<
  RpcClient,
  "listAdministrators" | "grantAdministrator" | "revokeAdministrator"
>;

const actorId = customerAccountIdSchema.make("synthetic-actor");
const otherId = customerAccountIdSchema.make("synthetic-other");
const actorEmail = testEmailAddress("roster-transport-actor");
const grantedEmail = testEmailAddress("roster-transport-granted");

const list = mock<RosterClient["listAdministrators"]>(() =>
  Effect.succeed([
    {
      accountId: actorId,
      email: actorEmail,
      grantedBy: null,
      grantedAt: "2026-11-01T10:00:00Z",
    },
  ])
);
const grant = mock<RosterClient["grantAdministrator"]>(({ email }) =>
  Effect.succeed({ result: { changed: true, email }, invalidated: [] })
);
const revoke = mock<RosterClient["revokeAdministrator"]>(() =>
  Effect.succeed({ result: { changed: true }, invalidated: [] })
);
const remote = mock(
  (
    _caller: Parameters<typeof rpcModule.withWorkspaceRpcClient>[0],
    _preview: Parameters<typeof rpcModule.withWorkspaceRpcClient>[1],
    run: (client: RosterClient) => Effect.Effect<unknown, unknown>
  ) =>
    run({
      listAdministrators: list,
      grantAdministrator: grant,
      revokeAdministrator: revoke,
    })
);
mock.module("@/shared/rpc/workspace-rpc-client.server", () => ({
  ...rpcModule,
  withWorkspaceRpcClient: remote,
}));

const { grantAdministrator, listAdministrators, revokeAdministrator } =
  await import("./administrator-roster-transport.server");
const { AdministratorRoster } = await import("./administrator-roster.service");
const { CurrentAdministrator } = await import("./current-administrator");

const localRoster = mock(() => Effect.succeed([]));

/** Remote calls never reach the local roster, so it only records a call. */
const withRequest = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  effect.pipe(
    Effect.provideService(CurrentWorkspaceRequestHeaders, new Headers()),
    Effect.provide(
      Layer.mergeAll(
        ConfigProvider.layer(
          ConfigProvider.fromEnvRecord({
            VERCEL_ENV: "production",
            WORKSPACE_ADMIN_TRANSPORT: "rpc",
          })
        ),
        Layer.mock(AdministratorRoster)({
          list: Effect.suspend(localRoster),
        }),
        Layer.succeed(CurrentAdministrator, {
          accountId: actorId,
          email: actorEmail,
        })
      )
    )
  );

test("lists the roster remotely with instants decoded", async () => {
  const grants = await Effect.runPromise(
    withRequest(listAdministrators("cs-CZ"))
  );
  expect(grants).toHaveLength(1);
  expect(grants[0]?.grantedAt.equals("2026-11-01T10:00:00Z")).toBe(true);
  expect(localRoster).not.toHaveBeenCalled();
});

test("grants remotely without naming the actor in the payload", async () => {
  const result = await Effect.runPromise(
    withRequest(grantAdministrator("cs-CZ", grantedEmail))
  );
  expect(result).toEqual({ changed: true, email: grantedEmail });
  expect(grant).toHaveBeenCalledWith({ email: grantedEmail });
});

test("reads remote refusals as the roster's own errors", async () => {
  grant.mockImplementationOnce(() =>
    Effect.fail(new AdministratorAccountNotFound())
  );
  const missing = await Effect.runPromise(
    Effect.flip(withRequest(grantAdministrator("cs-CZ", grantedEmail)))
  );
  expect(missing._tag).toBe("AdministratorAccountNotFoundError");

  revoke.mockImplementationOnce(() =>
    Effect.fail(new AdministratorSelfRevocation())
  );
  const self = await Effect.runPromise(
    Effect.flip(withRequest(revokeAdministrator("cs-CZ", actorId)))
  );
  expect(self._tag).toBe("AdministratorSelfRevocationError");

  revoke.mockImplementationOnce(() =>
    Effect.fail(new AdministratorRosterUnavailable())
  );
  const unavailable = await Effect.runPromise(
    Effect.flip(withRequest(revokeAdministrator("cs-CZ", otherId)))
  );
  expect(unavailable._tag).toBe("AdministratorRosterUnavailable");
});
