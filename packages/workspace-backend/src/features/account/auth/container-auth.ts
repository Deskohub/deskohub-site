import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import {
  type DeploymentStage,
  deploymentStageSchema,
} from "@deskohub/workspace-domain/shared/deployment/deployment-stage";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { authGatewayScreeningHeader } from "@deskohub/workspace-rpc";
import {
  Config,
  Context,
  Data,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
} from "effect";
import { makeAuthDatabase } from "../../../db/auth-database-client";
import { acquireContainerAuthDatabasePool } from "../../../db/container-database";
import { WorkspaceDatabase } from "../../../db/database.service";
import { WorkspaceDatabaseAdvisoryLock } from "../../../db/postgres-advisory-lock";
import { drizzleAuthTables } from "../../../db/schema/auth";
import { currentRequestHeaders } from "../../../shared/backend/workspace-request-context";
import { containerWebHandlerHost } from "../../../shared/container-web-handler";
import { AccountRoleGrants } from "../../administrators/backend/account-role-grants.service";
import { StandaloneFeatureFlagSourcesLayer } from "../../feature-flags/backend/standalone-feature-flag-sources";
import { AnalyticsConsentLedger } from "../../legal/backend/analytics-consent-ledger";
import { mirrorDeviceAnalyticsConsent } from "../../legal/backend/device-analytics-consent";
import { ReviewAccounts } from "../../review-accounts/backend/review-accounts.repository";
import { CustomerAgentTokenAuthority } from "../backend/auth/customer-agent-authorization.service";
import { CustomerAgentClientDirectory } from "../backend/auth/customer-agent-client-directory.service";
import { CustomerAgentConnections } from "../backend/auth/customer-agent-connections.service";
import { CustomerPasskeys } from "../backend/auth/customer-passkeys.service";
import { containerAccountDeletion } from "../backend/container-account-deletion";
import { CustomerAccountDeletionService } from "../backend/customer-account-deletion";
import {
  type BetterAuthHostEnvironment,
  localDevelopmentOrigin,
  resolveBetterAuthAllowedHosts,
  resolveCustomerMcpResource,
  resolvePasskeyRelyingParty,
} from "./auth-hosts";
import {
  isPasskeyReleased,
  isSignInCodeReleased,
} from "./auth-release-headers";
import { parseBetterAuthSecrets } from "./auth-secrets";
import { makeWorkspaceAuth, type WorkspaceAuthConfig } from "./auth-server";
import { containerSendMagicLink } from "./container-magic-link";
import { onSignInHost } from "./container-sign-in";
import { AccountDeletionAuthority } from "./delete-account-endpoint";
import { resolveGoogleSignInConfiguration } from "./google-sign-in-configuration";
import { LoginLifecycleRecords } from "./login-lifecycle-records.service";
import { reviewAccountCredentialsSchema } from "./review-account-credentials";
import { WorkspaceSessionAuthority } from "./rpc-session";
import type { RunAuthEffect, RunAuthEffectOrElse } from "./run-auth-effect";

interface WorkspaceAuthGateway {
  readonly publicOrigin: string;
  readonly handler: (request: Request) => Promise<Response>;
  /** Whether Better Auth trusts `origin` for its own endpoints. */
  readonly isTrustedOrigin: (origin: string) => Promise<boolean>;
}

export class ContainerAuthGateway extends Context.Service<
  ContainerAuthGateway,
  WorkspaceAuthGateway | null
>()("@deskohub/workspace-backend/ContainerAuthGateway") {}

/** Both readers are available together whenever Better Auth is configured. */
export class ContainerAccountReaders extends Context.Service<
  ContainerAccountReaders,
  Layer.Layer<CustomerPasskeys | CustomerAgentConnections> | null
>()("@deskohub/workspace-backend/ContainerAccountReaders") {
  static fromAuthority = (
    api: {
      readonly listPasskeys: (input: { headers: Headers }) => Promise<unknown>;
      readonly getOAuthConsents: (input: {
        headers: Headers;
      }) => Promise<unknown>;
    },
    directory: CustomerAgentClientDirectory["Service"]
  ) =>
    Layer.merge(
      CustomerPasskeys.fromRequestHeaders(currentRequestHeaders, (headers) =>
        api.listPasskeys({ headers })
      ),
      CustomerAgentConnections.fromRequestHeaders(
        currentRequestHeaders,
        (headers) => api.getOAuthConsents({ headers })
      ).pipe(
        Layer.provide(Layer.succeed(CustomerAgentClientDirectory, directory))
      )
    );
}

const httpsOrigin = Schema.String.check(
  Schema.makeFilter(
    (origin) =>
      origin.startsWith("https://") &&
      URL.canParse(origin) &&
      new URL(origin).origin === origin
  )
);

const allowedGatewayScreening = new Set([
  "pass",
  "verification-unavailable",
  "unenforced",
]);

const runEffect: RunAuthEffect = (operation) => (effect) =>
  Effect.runPromise(effect.pipe(Effect.withSpan(operation)));

const runEffectOrElse: RunAuthEffectOrElse =
  (operation, { failureCode, orElse }) =>
  (effect) =>
    Effect.runPromise(
      effect.pipe(
        Effect.catchCause((cause) =>
          Effect.logWarning("Workspace authentication hook failed", {
            code: failureCode,
          }).pipe(Effect.map(() => orElse(cause)))
        ),
        Effect.withSpan(operation)
      )
    );

class ContainerAuthConfigurationInvalid extends Data.TaggedError(
  "ContainerAuthConfigurationInvalid"
) {}

class AuthScreeningRefused extends Data.TaggedError("AuthScreeningRefused") {}

const authConfigurationInvalid = () => new ContainerAuthConfigurationInvalid();

// Better Auth callbacks run outside the originating Effect fiber. Share
// only the container services, never its caller, headers or active span.
const authHost = Effect.gen(function* () {
  const host = yield* containerWebHandlerHost;
  const database = yield* WorkspaceDatabase;
  return Layer.mergeAll(
    host.layer,
    host.configuration,
    Layer.succeed(WorkspaceDatabase, database)
  );
});

export const makeContainerDeleteAccount = Effect.fnUntraced(function* (
  deletion: Layer.Layer<
    CustomerAccountDeletionService,
    unknown,
    WorkspaceDatabase | WorkspaceDatabaseAdvisoryLock
  > = containerAccountDeletion
) {
  const environment = Layer.merge(
    yield* authHost,
    Layer.succeed(
      WorkspaceDatabaseAdvisoryLock,
      yield* WorkspaceDatabaseAdvisoryLock
    )
  );
  const request = (accountId: CustomerAccountId) =>
    Effect.flatMap(CustomerAccountDeletionService, (service) =>
      service.requestDeletion(accountId)
    ).pipe(Effect.provide(deletion));
  return (accountId: CustomerAccountId) =>
    request(accountId).pipe(
      Effect.tapCause(() =>
        Effect.logWarning("Workspace account deletion hook failed", {
          code: "account.deletion.provider-expiration",
        })
      ),
      Effect.withSpan("account.deletion.provider-expiration", { root: true }),
      Effect.provide(environment)
    );
});

export const makeContainerSignIn = Effect.fnUntraced(function* (
  stage: DeploymentStage
) {
  const environment = yield* authHost;
  const ledger = AnalyticsConsentLedger.Default.pipe(
    Layer.provide(StandaloneFeatureFlagSourcesLayer)
  );
  const mirrorAnalyticsConsent: WorkspaceAuthConfig["mirrorAnalyticsConsent"] =
    (input) =>
      mirrorDeviceAnalyticsConsent({
        ...input,
        source: "sign_in_mirror",
      }).pipe(
        Effect.asVoid,
        Effect.provide(ledger),
        onSignInHost(stage),
        Effect.provide(environment)
      );
  return {
    sendMagicLink: containerSendMagicLink(environment, runEffect, stage),
    mirrorAnalyticsConsent,
  };
});

interface WorkspaceAuthHost {
  readonly auth: ReturnType<typeof makeWorkspaceAuth>;
  readonly publicOrigin: string;
  readonly mcpResource: string;
  /**
   * Completes the headers of a call made for a caller, who forwards only a
   * cookie. A host whose Better Auth reads its base URL from each request
   * names its own host here.
   */
  readonly callerHeaders?: (headers: Headers) => Headers;
}

/** The sign-in services the handlers read, over the host's Better Auth. */
export const workspaceAuthServices = Effect.fnUntraced(function* ({
  auth,
  publicOrigin,
  mcpResource,
  callerHeaders = (headers) => headers,
}: WorkspaceAuthHost) {
  // Direct calls resolve the dynamic base URL from a host; the MCP
  // resource's host is trusted and needs no request store.
  const serverHeaders = () => new Headers({ host: new URL(mcpResource).host });
  const clientDirectory = yield* CustomerAgentClientDirectory.pipe(
    Effect.provide(
      CustomerAgentClientDirectory.fromAuthority({
        findPublicClient: (clientId) =>
          auth.api.findCustomerAgentClient({
            body: { clientId },
            headers: serverHeaders(),
          }),
      })
    )
  );

  return Context.make(ContainerAuthGateway, {
    publicOrigin,
    handler: auth.handler,
    isTrustedOrigin: async (origin) =>
      (await auth.$context).isTrustedOrigin(origin),
  }).pipe(
    Context.add(CustomerAgentTokenAuthority, {
      resource: mcpResource,
      validateAccessToken: (token) =>
        auth.api.verifyCustomerAgentAccessToken({
          body: { token },
          headers: serverHeaders(),
        }),
      findUser: async (accountId) =>
        (await auth.$context).internalAdapter.findUserById(accountId),
    }),
    Context.add(CustomerAgentClientDirectory, clientDirectory),
    Context.add(
      ContainerAccountReaders,
      ContainerAccountReaders.fromAuthority(
        {
          listPasskeys: ({ headers }) =>
            auth.api.listPasskeys({ headers: callerHeaders(headers) }),
          getOAuthConsents: ({ headers }) =>
            auth.api.getOAuthConsents({ headers: callerHeaders(headers) }),
        },
        clientDirectory
      )
    ),
    Context.add(WorkspaceSessionAuthority, {
      getSession: ({ headers, query }) =>
        auth.api.getSession({ headers: callerHeaders(headers), query }),
    }),
    Context.add(AccountDeletionAuthority, {
      deleteUser: async (headers) => {
        const deleted = await auth.api.deleteUser({
          body: {},
          headers: callerHeaders(headers),
          returnHeaders: true,
        });
        return deleted.headers;
      },
    })
  );
});

export const ContainerAuthLive = Layer.effectContext(
  Effect.gen(function* () {
    const configuredOrigin = yield* Config.option(
      Config.String("WORKSPACE_PUBLIC_ORIGIN")
    );
    if (Option.isNone(configuredOrigin)) {
      return Context.make(ContainerAuthGateway, null).pipe(
        Context.add(ContainerAccountReaders, null)
      );
    }
    const stage = yield* Config.schema(
      deploymentStageSchema,
      "WORKSPACE_DEPLOYMENT_STAGE"
    );
    const publicOrigin = yield* Schema.decodeUnknownEffect(
      stage === "development"
        ? Schema.Literal(localDevelopmentOrigin)
        : httpsOrigin
    )(configuredOrigin.value).pipe(Effect.mapError(authConfigurationInvalid));
    if (stage === "development") {
      yield* Config.schema(Schema.Literal("development"), "NODE_ENV");
      yield* Config.schema(Schema.Literal("development"), "VERCEL_ENV");
    }
    const customerFacingHost = workspaceSiteConstants.brand.domain;
    const hosts: BetterAuthHostEnvironment = {
      vercelEnv: stage,
      customerFacingHost,
      projectProductionUrl: undefined,
      deploymentUrl: stage === "preview" ? publicOrigin : undefined,
      branchUrl: undefined,
    };
    const allowed = resolveBetterAuthAllowedHosts(hosts);
    const passkey = resolvePasskeyRelyingParty(hosts);
    const mcp = resolveCustomerMcpResource(hosts, "/api/mcp");
    const config = yield* Config.all({
      authSecrets: Config.Redacted("BETTER_AUTH_SECRETS"),
      databaseUrl: Config.Redacted("DATABASE_URL"),
      reviewAccounts: Config.option(
        Config.Redacted("REVIEW_ACCOUNT_CREDENTIALS")
      ),
      googleClientId: Config.option(Config.String("GOOGLE_CLIENT_ID")),
      googleClientSecret: Config.option(
        Config.Redacted("GOOGLE_CLIENT_SECRET")
      ),
    });
    const googleSignIn = resolveGoogleSignInConfiguration({
      GOOGLE_CLIENT_ID: Option.getOrUndefined(config.googleClientId),
      GOOGLE_CLIENT_SECRET: Option.getOrUndefined(
        Option.map(config.googleClientSecret, Redacted.value)
      ),
    });
    const secrets = parseBetterAuthSecrets(Redacted.value(config.authSecrets));
    const reviewAccounts = yield* Option.match(config.reviewAccounts, {
      onNone: () => Effect.succeed([]),
      onSome: (raw) =>
        Schema.decodeUnknownEffect(reviewAccountCredentialsSchema)(
          Redacted.value(raw)
        ).pipe(Effect.mapError(authConfigurationInvalid)),
    });
    if (
      allowed.kind !== "valid" ||
      passkey.kind !== "valid" ||
      mcp.kind !== "valid" ||
      secrets.kind !== "valid" ||
      googleSignIn.kind === "invalid" ||
      !allowed.hosts.includes(new URL(publicOrigin).host)
    ) {
      return yield* Effect.fail(authConfigurationInvalid());
    }

    const database = yield* WorkspaceDatabase;
    const lock = yield* WorkspaceDatabaseAdvisoryLock;
    const deleteAccount = yield* makeContainerDeleteAccount();
    const signIn = yield* makeContainerSignIn(stage);
    const pool = yield* acquireContainerAuthDatabasePool(config.databaseUrl);

    const auth = makeWorkspaceAuth({
      database: drizzleAdapter(makeAuthDatabase(pool), {
        provider: "pg",
        schema: drizzleAuthTables,
        schemaName: "auth",
      }),
      secrets: secrets.secrets,
      allowedHosts:
        stage === "production" ? allowed.hosts : [new URL(publicOrigin).host],
      publicOrigin,
      nativeAppLinkOrigin: `https://${customerFacingHost}`,
      passkeyRelyingParty: passkey.relyingParty,
      customerMcpResource: mcp.resource,
      httpsOnly: stage !== "development",
      reviewAccountCredentials: reviewAccounts ?? [],
      googleSignIn:
        googleSignIn.kind === "enabled" ? googleSignIn.credentials : undefined,
      ...signIn,
      runEffect,
      runEffectOrElse,
      verifySignIn: (headers) =>
        allowedGatewayScreening.has(
          headers?.get(authGatewayScreeningHeader) ?? ""
        )
          ? Effect.void
          : Effect.fail(new AuthScreeningRefused()),
      passkeysEnabled: (headers) => Effect.succeed(isPasskeyReleased(headers)),
      signInCodeEnabled: (headers) =>
        Effect.succeed(isSignInCodeReleased(headers)),
      services: Layer.mergeAll(
        AccountRoleGrants.Default,
        LoginLifecycleRecords.Default,
        ReviewAccounts.Default
      ).pipe(
        Layer.provide(Layer.succeed(WorkspaceDatabase, database)),
        Layer.provideMerge(Layer.succeed(WorkspaceDatabaseAdvisoryLock, lock))
      ),
      deleteAccount,
    });

    return yield* workspaceAuthServices({
      auth,
      publicOrigin,
      mcpResource: mcp.resource,
    });
  })
);
