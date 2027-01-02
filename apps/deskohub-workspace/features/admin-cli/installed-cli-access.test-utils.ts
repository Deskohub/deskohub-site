import { afterAll, afterEach, beforeEach, expect, spyOn } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationActorEmail,
  AdministrationActorName,
  CliAuthenticationCode,
  CliSessionId,
  CurrentAdministrationCaller,
} from "@deskohub/workspace-admin-api";
import type {
  AdministratorSessionOptions,
  recordAdministratorAccess,
} from "@deskohub/workspace-backend/shared/testing/administration-rpc.test-utils";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  nameChangedRecord,
  reportChanged,
  reportVerdict,
} from "@deskohub/workspace-domain/features/admin-cli/administration-action";
import {
  AdminCliSessionRpcs,
  AdminCliUnavailable,
  type ApproveCliAuthenticationRequest,
  Caller,
  type CliApprovalRequest,
  CliApprovalUnavailable,
  type CliSessionAdministrationItem,
  type DescribeCliApprovalRequest,
  type RenameCliSessionRequest,
  type RevokeCliSessionRequest,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import { Effect, Layer, Logger } from "effect";
import { RpcServer } from "effect/rpc";
import {
  type administrationHeaders,
  administrationPreviewFixtures,
  serveAdministrationApi,
} from "@/features/administration/installed-administration.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";

const syntheticSessionToken = "synthetic-installed-cli-session-token";
const syntheticOtherSessionToken = "synthetic-installed-cli-other-token";

export const syntheticSessionCookie = `__Secure-better-auth.session_token=${syntheticSessionToken}`;
export const syntheticOtherSessionCookie = `__Secure-better-auth.session_token=${syntheticOtherSessionToken}`;
export const syntheticNoisyCookies = `${syntheticSessionCookie}; NEXT_LOCALE=cs-CZ; ph_synthetic_posthog=synthetic; __Host-workspace-marketing-pending=1`;

export const syntheticAdminUser = {
  id: "synthetic-installed-cli-admin",
  email: testEmailAddress("installed-cli-admin"),
  emailVerified: true,
  name: "Synthetic Installed CLI Admin",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

export const syntheticOtherAdminUser = {
  id: "synthetic-installed-cli-other-admin",
  email: testEmailAddress("installed-cli-other-admin"),
  emailVerified: true,
  name: "Synthetic Other CLI Admin",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

export const syntheticAuthCode = CliAuthenticationCode.make("c".repeat(43));
export const syntheticUnknownAuthCode = CliAuthenticationCode.make(
  "u".repeat(43)
);

export const syntheticOwnSessionId = CliSessionId.make(
  "01980000-0000-7000-8000-000000000201"
);
export const syntheticOtherSessionId = CliSessionId.make(
  "01980000-0000-7000-8000-000000000202"
);
export const syntheticApprovalRequestId =
  "01980000-0000-7000-8000-000000000203";

export const installedApprovalRequestFixture: CliApprovalRequest = {
  id: syntheticApprovalRequestId,
  clientName: "Synthetic Preview CLI",
  cliVersion: "1.43.0",
  buildTarget: "linux-arm64",
  createdAt: "2026-11-29T10:00:00.000Z",
  expiresAt: "2026-11-29T10:05:00.000Z",
  state: "pending",
};

export const installedOwnSessionFixture: CliSessionAdministrationItem = {
  id: syntheticOwnSessionId,
  clientName: "Synthetic Admin Laptop",
  cliVersion: "1.43.0",
  buildTarget: "darwin-arm64",
  createdAt: "2026-11-20T09:00:00.000Z",
  lastUsedAt: "2026-11-29T09:30:00.000Z",
  approvedBy: AdministrationActorName.make(syntheticAdminUser.email),
  approvedByEmail: AdministrationActorEmail.make(syntheticAdminUser.email),
  expiresAt: "2026-12-20T09:00:00.000Z",
  revokedAt: null,
  status: "active",
};

export const installedOtherSessionFixture: CliSessionAdministrationItem = {
  id: syntheticOtherSessionId,
  clientName: "Synthetic Other Laptop",
  cliVersion: "1.42.0",
  buildTarget: "linux-x64-baseline",
  createdAt: "2026-11-21T09:00:00.000Z",
  lastUsedAt: "2026-11-29T08:00:00.000Z",
  approvedBy: AdministrationActorName.make(syntheticOtherAdminUser.email),
  approvedByEmail: AdministrationActorEmail.make(syntheticOtherAdminUser.email),
  expiresAt: null,
  revokedAt: null,
  status: "active",
};

interface RecordedCliRpcCall {
  readonly rpc: string;
  readonly locale: string;
  readonly actorAccountId: string;
  readonly actorEmail: string;
  readonly payload: unknown;
}

export interface InstalledCliApiOptions extends AdministratorSessionOptions {
  readonly review?: boolean;
  readonly describeApproval?: (
    payload: typeof DescribeCliApprovalRequest.Type,
    actor: { readonly accountId: string; readonly email: string }
  ) => Effect.Effect<
    {
      readonly administratorEmail: string;
      readonly request: CliApprovalRequest | null;
    },
    AdminCliUnavailable
  >;
  readonly listSessions?: (actor: {
    readonly accountId: string;
    readonly email: string;
  }) => Effect.Effect<
    {
      readonly administratorEmail: string;
      readonly sessions: ReadonlyArray<CliSessionAdministrationItem>;
    },
    AdminCliUnavailable
  >;
  readonly approveAuthentication?: (
    payload: typeof ApproveCliAuthenticationRequest.Type,
    actor: { readonly accountId: string; readonly email: string }
  ) => Effect.Effect<
    {
      readonly result: CliApprovalRequest;
      readonly invalidated: readonly [];
    },
    AdminCliUnavailable | CliApprovalUnavailable
  >;
  readonly revokeSession?: (
    payload: typeof RevokeCliSessionRequest.Type,
    actor: { readonly accountId: string; readonly email: string }
  ) => Effect.Effect<
    {
      readonly result: { readonly revoked: boolean };
      readonly invalidated: readonly [];
    },
    AdminCliUnavailable
  >;
  readonly renameSession?: (
    payload: typeof RenameCliSessionRequest.Type,
    actor: { readonly accountId: string; readonly email: string }
  ) => Effect.Effect<
    {
      readonly result: { readonly renamed: boolean };
      readonly invalidated: readonly [];
    },
    AdminCliUnavailable
  >;
}

const sessionOwnedBy = (sessionId: CliSessionId, accountId: string) =>
  (sessionId === syntheticOwnSessionId &&
    accountId === syntheticAdminUser.id) ||
  (sessionId === syntheticOtherSessionId &&
    accountId === syntheticOtherAdminUser.id);

const serveInstalledCliApi = (
  expected: PreviewProofTarget,
  options: InstalledCliApiOptions,
  access: ReturnType<typeof recordAdministratorAccess>,
  disposables: (() => Promise<void>)[]
) => {
  const handlerCalls: RecordedCliRpcCall[] = [];

  const recordCall = <P>(rpc: string, payload: P) =>
    Effect.gen(function* () {
      const { locale } = yield* Caller;
      const { actor } = yield* CurrentAdministrationCaller;
      handlerCalls.push({
        rpc,
        locale,
        actorAccountId: actor.accountId,
        actorEmail: actor.email,
        payload,
      });
      return actor;
    });

  const handlers = AdminCliSessionRpcs.toLayer(
    AdminCliSessionRpcs.of({
      "AdminCli.describeApproval": (payload) =>
        recordCall("AdminCli.describeApproval", payload).pipe(
          Effect.flatMap((actor) =>
            options.describeApproval
              ? options.describeApproval(payload, actor)
              : Effect.succeed({
                  administratorEmail: actor.email,
                  request:
                    payload.code === syntheticAuthCode
                      ? installedApprovalRequestFixture
                      : null,
                })
          )
        ),
      "AdminCli.listSessions": () =>
        recordCall("AdminCli.listSessions", undefined).pipe(
          Effect.flatMap((actor) => {
            if (options.listSessions) {
              return options.listSessions(actor);
            }
            let sessions: ReadonlyArray<CliSessionAdministrationItem> = [];
            if (actor.accountId === syntheticAdminUser.id) {
              sessions = [installedOwnSessionFixture];
            } else if (actor.accountId === syntheticOtherAdminUser.id) {
              sessions = [installedOtherSessionFixture];
            }
            return Effect.succeed({
              administratorEmail: actor.email,
              sessions,
            });
          })
        ),
      "AdminCli.approveAuthentication": (payload) =>
        recordCall("AdminCli.approveAuthentication", payload).pipe(
          Effect.flatMap((actor) => {
            if (options.approveAuthentication) {
              return options.approveAuthentication(payload, actor);
            }
            if (payload.code !== syntheticAuthCode) {
              return Effect.fail(
                new CliApprovalUnavailable({
                  message:
                    "This authentication request is invalid or has expired.",
                })
              );
            }
            return Effect.gen(function* () {
              yield* nameChangedRecord(installedApprovalRequestFixture.id);
              yield* reportVerdict("changed");
              return {
                result: {
                  ...installedApprovalRequestFixture,
                  state: "approved" as const,
                },
                invalidated: [] as const,
              };
            });
          })
        ),
      "AdminCli.revokeSession": (payload) =>
        recordCall("AdminCli.revokeSession", payload).pipe(
          Effect.flatMap((actor) => {
            if (options.revokeSession) {
              return options.revokeSession(payload, actor);
            }
            const revoked = sessionOwnedBy(payload.sessionId, actor.accountId);
            return reportChanged(revoked).pipe(
              Effect.as({
                result: { revoked },
                invalidated: [] as const,
              })
            );
          })
        ),
      "AdminCli.renameSession": (payload) =>
        recordCall("AdminCli.renameSession", payload).pipe(
          Effect.flatMap((actor) => {
            if (options.renameSession) {
              return options.renameSession(payload, actor);
            }
            const renamed = sessionOwnedBy(payload.sessionId, actor.accountId);
            return reportChanged(renamed).pipe(
              Effect.as({
                result: { renamed },
                invalidated: [] as const,
              })
            );
          })
        ),
    })
  );

  const handlersLayer = Layer.mergeAll(
    handlers,
    access.layer,
    WorkspaceRpcSerialization,
    Logger.layer([])
  );
  const answer = serveAdministrationApi(expected, disposables, (path) =>
    RpcServer.layerHttp({
      group: AdminCliSessionRpcs,
      path,
      protocol: "http",
      disableFatalDefects: true,
    }).pipe(Layer.provide(handlersLayer))
  );

  const { forwardedCookies, sessionQueries, grantLookups, actionLog } = access;
  return {
    forwardedCookies,
    sessionQueries,
    grantLookups,
    actionLog,
    handlerCalls,
    answer,
  };
};

export { AdminCliUnavailable, CliApprovalUnavailable };

export const installedCliPreviews = (
  requestHeaders: ReturnType<typeof administrationHeaders>,
  makeAccess: typeof recordAdministratorAccess
) => {
  const { openBootSession, disposables, openAdministrationPreview } =
    administrationPreviewFixtures();
  const workspaceLogs = captureWorkspaceLogs();
  const ambientFetch = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      async () => {
        throw new Error("unexpected ambient fetch");
      },
      { preconnect: () => {} }
    )
  );

  afterAll(() => {
    ambientFetch.mockRestore();
  });
  beforeEach(() => {
    ambientFetch.mockClear();
  });
  afterEach(() => {
    workspaceLogs.reset();
    expect(ambientFetch).not.toHaveBeenCalled();
  });

  const openInstalledCliPreview = (
    target: PreviewProofTarget,
    options: InstalledCliApiOptions
  ) => {
    const adminAccess = makeAccess({
      ...options,
      isReviewAccount: () => Effect.succeed(options.review ?? false),
    });
    return openAdministrationPreview(
      target,
      serveInstalledCliApi(target, options, adminAccess, disposables)
    );
  };

  type InstalledCliPreview = Awaited<
    ReturnType<typeof openInstalledCliPreview>
  >;

  const runInInstalledPreview = <A>(
    preview: Pick<InstalledCliPreview, "session" | "origin">,
    headers: Headers,
    run: () => Promise<A>,
    path = "/cs-CZ/admin/cli/sessions"
  ) =>
    withPreviewFrontendSession(
      preview.session,
      new Request(`${preview.origin}${path}`),
      () => requestHeaders.run(headers, run)
    );

  const expectLogsExcludeCredentials = () => {
    const serialized = JSON.stringify(workspaceLogs.records());
    expect(serialized.includes(syntheticSessionCookie)).toBe(false);
    expect(serialized.includes(syntheticSessionToken)).toBe(false);
    expect(serialized.includes(syntheticOtherSessionToken)).toBe(false);
    expect(serialized.includes(syntheticAuthCode)).toBe(false);
    expect(serialized.includes(syntheticUnknownAuthCode)).toBe(false);
    expect(serialized.includes(syntheticAdminUser.email)).toBe(false);
    expect(serialized.includes(syntheticAdminUser.id)).toBe(false);
    expect(serialized.includes(syntheticOtherAdminUser.email)).toBe(false);
    expect(serialized.includes(syntheticOtherAdminUser.id)).toBe(false);
  };

  return {
    openBootSession,
    openInstalledCliPreview,
    runInInstalledPreview,
    expectLogsExcludeCredentials,
  };
};
