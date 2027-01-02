import { afterAll, afterEach, beforeEach, expect, spyOn } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  AdministrationInstant,
  AdministrationProviderCredentialId,
  AdministrationStandaloneAccessCodeAttemptId,
  type AdministrationStandaloneAccessCodeCreationOutcome,
  AdministrationStandaloneAccessCodeName,
  AdministrationStandaloneAccessCodePin,
  AdministrationWorkspaceSiteLocalWholeHourDateTime,
} from "@deskohub/workspace-admin-api";
import type { CallerContextLive } from "@deskohub/workspace-backend";
import type {
  StandaloneAccessCodeAdministration,
  StandaloneAccessCodeCreationError,
} from "@deskohub/workspace-backend/features/access-codes/backend/standalone-access-code-administration.service";
import type { standaloneAccessCodeRpcHandlersWith } from "@deskohub/workspace-backend/features/access-codes/standalone-access-code-rpc-handlers";
import type { AuthoritySession } from "@deskohub/workspace-backend/features/account/auth/customer-account-session";
import type {
  RequireAdministratorLive,
  WorkspaceSessionAuthority,
} from "@deskohub/workspace-backend/features/account/auth/rpc-session";
import type { AdministrationAccessRpcHandlers } from "@deskohub/workspace-backend/features/administrators/administration-access-rpc-handlers";
import type { AccountRoleGrants } from "@deskohub/workspace-backend/features/administrators/backend/account-role-grants.service";
import type { ReviewAccounts } from "@deskohub/workspace-backend/features/review-accounts/backend/review-accounts.repository";
import type { inMemoryAdministrationActionLog } from "@deskohub/workspace-backend/shared/testing/administration-action-log-fixtures";
import type { PreviewProofTarget } from "@deskohub/workspace-cloud-run/preview-proof-target";
import {
  AdministrationAccessRpcs,
  CallerContext,
  StandaloneAccessCodeRpcs,
  WorkspaceRpcSerialization,
} from "@deskohub/workspace-rpc";
import type { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Effect, Layer, Logger, Schema } from "effect";
import { Rpc, RpcGroup, RpcServer } from "effect/rpc";
import {
  type administrationHeaders,
  administrationPreviewFixtures,
  serveAdministrationApi,
} from "@/features/administration/installed-administration.test-utils";
import { withPreviewFrontendSession } from "@/shared/rpc/preview-frontend-request.server";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";

const syntheticSessionToken = "synthetic-installed-access-session-token";
const syntheticOtherSessionToken = "synthetic-installed-access-other-token";

export const syntheticSessionCookie = `__Secure-better-auth.session_token=${syntheticSessionToken}`;
export const syntheticOtherSessionCookie = `__Secure-better-auth.session_token=${syntheticOtherSessionToken}`;
export const syntheticNoisyCookies = `${syntheticSessionCookie}; NEXT_LOCALE=cs-CZ; ph_synthetic_posthog=synthetic; __Host-workspace-marketing-pending=1`;

export const syntheticAdminUser = {
  id: "synthetic-installed-access-admin",
  email: testEmailAddress("installed-access-admin"),
  emailVerified: true,
  name: "Synthetic Installed Access Admin",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

export const syntheticOtherAdminUser = {
  id: "synthetic-installed-access-other-admin",
  email: testEmailAddress("installed-access-other-admin"),
  emailVerified: true,
  name: "Synthetic Other Access Admin",
  createdAt: new Date(0),
  updatedAt: new Date(0),
  deletionRequestedAt: null,
};

export const syntheticAttemptId = Schema.decodeSync(
  AdministrationStandaloneAccessCodeAttemptId
)("01980000-0000-7000-8000-000000000301");

export const syntheticCleanupTargetAttemptId = Schema.decodeSync(
  AdministrationStandaloneAccessCodeAttemptId
)("01980000-0000-7000-8000-000000000302");

const syntheticAccessName = Schema.decodeSync(
  AdministrationStandaloneAccessCodeName
)("Synthetic Room A");

const syntheticCleanupTargetName = Schema.decodeSync(
  AdministrationStandaloneAccessCodeName
)("Synthetic Stale Room");

const decodeSiteHour = Schema.decodeSync(
  AdministrationWorkspaceSiteLocalWholeHourDateTime
);

const syntheticStartsAt = decodeSiteHour("2026-09-10T10:00");
const syntheticEndsAt = decodeSiteHour("2026-09-10T12:00");

export const syntheticValidInput = {
  attemptId: syntheticAttemptId,
  name: syntheticAccessName,
  startsAt: syntheticStartsAt,
  endsAt: syntheticEndsAt,
};

export const syntheticCleanupTarget = {
  attemptId: syntheticCleanupTargetAttemptId,
  name: syntheticCleanupTargetName,
};

const syntheticProviderCredentialId = Schema.decodeSync(
  AdministrationProviderCredentialId
)("synthetic-credential-placeholder");

const syntheticPinPlaceholder = Schema.decodeSync(
  AdministrationStandaloneAccessCodePin
)("1234567");

export const syntheticCreatedOutcome: AdministrationStandaloneAccessCodeCreationOutcome =
  {
    outcome: "created",
    attemptId: syntheticAttemptId,
    providerCredentialId: syntheticProviderCredentialId,
    name: syntheticAccessName,
    startsAt: syntheticStartsAt,
    endsAt: syntheticEndsAt,
    issuedAt: AdministrationInstant.make("2026-09-10T09:00:00.000Z"),
    pin: syntheticPinPlaceholder,
  };

export const syntheticAlreadyCreatedOutcome: AdministrationStandaloneAccessCodeCreationOutcome =
  {
    outcome: "already-created",
    attemptId: syntheticAttemptId,
    providerCredentialId: syntheticProviderCredentialId,
    name: syntheticAccessName,
    startsAt: syntheticStartsAt,
    endsAt: syntheticEndsAt,
    issuedAt: AdministrationInstant.make("2026-09-10T09:00:00.000Z"),
  };

export type StandaloneCreateCall = Parameters<
  StandaloneAccessCodeAdministration["Service"]["create"]
>[0];

type GrantLookup = Parameters<AccountRoleGrants["Service"]["has"]>[0];

export interface InstalledAccessApiOptions {
  readonly getSession: (headers: Headers) => Promise<AuthoritySession>;
  readonly hasGrant?: (
    lookup: GrantLookup
  ) => Effect.Effect<boolean, EffectDrizzleQueryError>;
  readonly review?: boolean;
  readonly reviewFails?: () => EffectDrizzleQueryError;
  readonly refuseActionLog?: boolean;
  readonly create?: (
    input: StandaloneCreateCall
  ) => Effect.Effect<
    AdministrationStandaloneAccessCodeCreationOutcome,
    StandaloneAccessCodeCreationError
  >;
}

export interface InstalledAccessBackendDeps {
  readonly AdministrationAccessRpcHandlers: typeof AdministrationAccessRpcHandlers;
  readonly standaloneAccessCodeRpcHandlersWith: typeof standaloneAccessCodeRpcHandlersWith;
  readonly StandaloneAccessCodeAdministration: typeof StandaloneAccessCodeAdministration;
  readonly RequireAdministratorLive: typeof RequireAdministratorLive;
  readonly CallerContextLive: typeof CallerContextLive;
  readonly WorkspaceSessionAuthority: typeof WorkspaceSessionAuthority;
  readonly AccountRoleGrants: typeof AccountRoleGrants;
  readonly ReviewAccounts: typeof ReviewAccounts;
  readonly inMemoryAdministrationActionLog: typeof inMemoryAdministrationActionLog;
  readonly reportAnswer: (
    outcome: AdministrationStandaloneAccessCodeCreationOutcome["outcome"]
  ) => Effect.Effect<void>;
}

const AccessPreviewRpcs = AdministrationAccessRpcs.merge(
  StandaloneAccessCodeRpcs
);

const serveInstalledAccessApi = (
  expected: PreviewProofTarget,
  options: InstalledAccessApiOptions,
  deps: InstalledAccessBackendDeps,
  disposables: (() => Promise<void>)[]
) => {
  const forwardedCookies: Array<string | null> = [];
  const grantLookups: GrantLookup[] = [];
  const sessionQueries: Parameters<
    WorkspaceSessionAuthority["Service"]["getSession"]
  >[0]["query"][] = [];
  const serviceCreateCalls: StandaloneCreateCall[] = [];
  const rawResponses: string[] = [];
  const accessRpcRequests: string[] = [];
  const actionLog = deps.inMemoryAdministrationActionLog();
  if (options.refuseActionLog) {
    actionLog.refuse(true);
  }

  const grantsLayer = Layer.mock(deps.AccountRoleGrants)({
    has: (key) => {
      grantLookups.push(key);
      // Matches AccountRoleGrants.Default (`outsideReviewAccounts`): a review
      // account holds no administrator role even if a grant row exists.
      if (options.review) {
        return Effect.succeed(false);
      }
      return options.hasGrant ? options.hasGrant(key) : Effect.succeed(true);
    },
  });

  const sessionAndReviewsLayer = Layer.mergeAll(
    Layer.succeed(deps.WorkspaceSessionAuthority, {
      getSession: ({ headers, query }) => {
        forwardedCookies.push(headers.get("cookie"));
        sessionQueries.push(query);
        return options.getSession(headers);
      },
    }),
    Layer.mock(deps.ReviewAccounts)({
      isReviewAccount: () =>
        options.reviewFails
          ? Effect.fail(options.reviewFails())
          : Effect.succeed(options.review ?? false),
    })
  );

  const standaloneService = deps.StandaloneAccessCodeAdministration.of({
    create: (input) => {
      serviceCreateCalls.push(input);
      if (options.create) {
        return options.create(input);
      }
      return deps
        .reportAnswer(syntheticCreatedOutcome.outcome)
        .pipe(Effect.as(syntheticCreatedOutcome));
    },
  });

  const standaloneHandlers = deps.standaloneAccessCodeRpcHandlersWith(
    (effect) =>
      Effect.provideService(
        effect,
        deps.StandaloneAccessCodeAdministration,
        standaloneService
      )
  );

  const handlersLayer = Layer.mergeAll(
    deps.AdministrationAccessRpcHandlers,
    standaloneHandlers,
    deps.RequireAdministratorLive,
    deps.CallerContextLive,
    WorkspaceRpcSerialization,
    Logger.layer([])
  ).pipe(
    Layer.provide(
      Layer.mergeAll(sessionAndReviewsLayer, grantsLayer, actionLog.layer)
    )
  );

  const handler = serveAdministrationApi(expected, disposables, (path) =>
    RpcServer.layerHttp({
      group: AccessPreviewRpcs,
      path,
      protocol: "http",
      disableFatalDefects: true,
    }).pipe(Layer.provide(handlersLayer))
  );

  return {
    forwardedCookies,
    sessionQueries,
    grantLookups,
    actionLog,
    serviceCreateCalls,
    rawResponses,
    accessRpcRequests,
    answer: async (request: Request) => {
      if (request.method === "POST") {
        const body = await request.clone().text();
        if (body.includes("AdminAccess.")) {
          accessRpcRequests.push(body);
        }
      }
      const response = await handler(request);
      if (request.method === "POST") {
        rawResponses.push(await response.clone().text());
      }
      return response;
    },
  };
};

export const serveMalformedCurrentAccessApi = (
  expected: PreviewProofTarget,
  malformedValue: string,
  deps: Pick<
    InstalledAccessBackendDeps,
    "CallerContextLive" | "WorkspaceSessionAuthority" | "ReviewAccounts"
  >,
  disposables: (() => Promise<void>)[]
) => {
  const MalformedAccessRpcs = RpcGroup.make(
    Rpc.make("AdminAccess.currentAccess", {
      success: Schema.String,
    })
  ).middleware(CallerContext);

  const handlersLayer = Layer.mergeAll(
    MalformedAccessRpcs.toLayer(
      MalformedAccessRpcs.of({
        "AdminAccess.currentAccess": () => Effect.succeed(malformedValue),
      })
    ),
    deps.CallerContextLive,
    WorkspaceRpcSerialization,
    Logger.layer([])
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(deps.WorkspaceSessionAuthority, {
          getSession: async () => ({ user: syntheticAdminUser }),
        }),
        Layer.mock(deps.ReviewAccounts)({
          isReviewAccount: () => Effect.succeed(false),
        })
      )
    )
  );

  return serveAdministrationApi(expected, disposables, (path) =>
    RpcServer.layerHttp({
      group: MalformedAccessRpcs,
      path,
      protocol: "http",
      disableFatalDefects: true,
    }).pipe(Layer.provide(handlersLayer))
  );
};

export const installedAccessPreviews = (
  requestHeaders: ReturnType<typeof administrationHeaders>,
  deps: InstalledAccessBackendDeps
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

  const openInstalledAccessPreview = (
    target: PreviewProofTarget,
    options: InstalledAccessApiOptions
  ) =>
    openAdministrationPreview(
      target,
      serveInstalledAccessApi(target, options, deps, disposables)
    );

  type InstalledAccessPreview = Awaited<
    ReturnType<typeof openInstalledAccessPreview>
  >;

  const runInInstalledPreview = <A>(
    preview: Pick<InstalledAccessPreview, "session" | "origin">,
    headers: Headers,
    run: () => Promise<A>,
    path = "/cs-CZ/admin/access-codes"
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
    expect(serialized.includes(syntheticAdminUser.email)).toBe(false);
    expect(serialized.includes(syntheticAdminUser.id)).toBe(false);
    expect(serialized.includes(syntheticOtherAdminUser.email)).toBe(false);
    expect(serialized.includes(syntheticOtherAdminUser.id)).toBe(false);
    expect(serialized.includes(syntheticPinPlaceholder)).toBe(false);
    expect(serialized.includes(syntheticProviderCredentialId)).toBe(false);
  };

  return {
    disposables,
    openBootSession,
    openInstalledAccessPreview,
    runInInstalledPreview,
    expectLogsExcludeCredentials,
  };
};
