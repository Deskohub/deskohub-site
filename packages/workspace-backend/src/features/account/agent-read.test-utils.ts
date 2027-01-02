import { DotyposService } from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import type { Caller } from "@deskohub/workspace-rpc";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Cause, Effect, Layer, Logger, Option, References } from "effect";
import { makeRecordingAdvisoryLock } from "../../db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import {
  installedPreviewStatement,
  ordinaryHostStatement,
  validTaskPublicationFor,
} from "../../shared/preview-host-markers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "../../shared/preview-runtime.test-utils";
import { workspaceHost } from "../../shared/workspace-host";
import { StandaloneBackendHost } from "../../standalone-backend-host";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import {
  type DirectoryOutcome,
  recordRegisteredClients,
} from "./auth/registered-agent-client.test-utils";
import { WorkspaceSessionAuthority } from "./auth/rpc-session";

const createdAt = new Date("2026-01-01T00:00:00Z");
export const agentClientId = "https://agent.example/oauth/client.json";

export const sessionCookie = (login: string) =>
  `__Secure-better-auth.session_token=${login}`;

const loginOf = (headers: Headers) =>
  headers.get("cookie")?.split("session_token=")[1]?.split(";")[0] ?? "";

export const userOf = (login: string) => ({
  id: `account-${login}`,
  email: testEmailAddress(`agent-session-${login}`),
  emailVerified: true,
  name: `Synthetic ${login}`,
  createdAt,
  updatedAt: createdAt,
});

export const caller = (
  overrides: Partial<typeof Caller.Service> = {}
): typeof Caller.Service => ({
  correlationId: crypto.randomUUID(),
  locale: "cs-CZ",
  clientAddress: Option.none(),
  userAgent: Option.none(),
  ...overrides,
});

export const signedIn = (login: string) =>
  caller({ cookie: sessionCookie(login) });

export type HostOptions = {
  readonly email?: string;
  readonly emailVerified?: boolean;
  readonly deletionRequested?: boolean;
  readonly deletionRequestedByLogin?: Readonly<Record<string, boolean>>;
  readonly review?: boolean;
  readonly reviewFails?: boolean;
  readonly stale?: boolean;
  readonly sessionFailure?: unknown;
  readonly omitAuthority?: boolean;
  readonly directory?: DirectoryOutcome;
  readonly administratorLogins?: ReadonlyArray<string>;
  readonly grantQueryFails?: boolean;
  readonly dotypos?: false;
  readonly role?: "ordinary" | "api" | "tasks-worker";
  readonly runtimePr?: number;
  /** An installation whose external providers are missing. */
  readonly taskPublicationOnly?: true;
};

/** What the host states it is, with the task publication it was given. */
const statementOf = (
  options: HostOptions,
  runtime: ReturnType<typeof runtimeFor>,
  role: "api" | "tasks-worker"
) => {
  if (options.taskPublicationOnly) {
    return Layer.merge(
      workspaceHost("installed-preview"),
      validTaskPublicationFor(runtime, "api")
    );
  }
  return options.role === "ordinary"
    ? ordinaryHostStatement
    : installedPreviewStatement(bindingFor(runtime), role);
};

export const installedHost = async (
  prNumber: number,
  options: HostOptions = {}
) => {
  const adminAccountIds = new Set(
    (options.administratorLogins ?? []).map((login) => `account-${login}`)
  );
  const directoryOutcome: DirectoryOutcome = options.directory ?? {
    kind: "unconfigured",
  };
  const { directoryLookups, query, readersLayer } = recordRegisteredClients(
    directoryOutcome,
    agentClientId
  );
  const database = await makeRecordingWorkspaceDatabase((sql, params) => {
    if (sql.includes('"account_role_grants"')) {
      if (options.grantQueryFails)
        throw new Error("Synthetic grant lookup failure");
      const accountId = String(params[0] ?? "");
      return adminAccountIds.has(accountId) ? [[accountId]] : [];
    }
    return query(sql, params);
  });
  const lock = makeRecordingAdvisoryLock();
  const role = options.role === "tasks-worker" ? "tasks-worker" : "api";
  const runtime = runtimeFor(prNumber, role);
  const { calendar, calendarResources } = makePreviewHarness(`pr-${prNumber}`);
  const dotyposRequests: string[] = [];
  const { service } = makeInMemoryDotypos(
    {},
    {
      onRequest: ({ operation }) =>
        Effect.sync(() => {
          dotyposRequests.push(operation);
        }),
    }
  );

  let sessionReads = 0;

  const logged: unknown[] = [];
  const logger = Logger.make(({ logLevel, message, fiber }) => {
    if (logLevel === "Warn" || logLevel === "Error") {
      const annotations = fiber.getRef(References.CurrentLogAnnotations);
      logged.push({ logLevel, message, annotations });
    }
  });

  const authorityLayer = options.omitAuthority
    ? Layer.empty
    : Layer.succeed(WorkspaceSessionAuthority, {
        getSession: async ({ headers }) => {
          sessionReads += 1;
          if (options.sessionFailure !== undefined) {
            throw options.sessionFailure;
          }
          if (options.stale) return null;
          const login = loginOf(headers);
          if (!login) return null;
          const deletionRequested =
            options.deletionRequestedByLogin?.[login] ??
            options.deletionRequested ??
            false;
          return {
            user: {
              ...userOf(login),
              ...(options.email !== undefined && { email: options.email }),
              emailVerified: options.emailVerified ?? true,
              deletionRequestedAt: deletionRequested ? createdAt : null,
            },
          };
        },
      });

  const services = Layer.mergeAll(
    database.layer,
    lock.layer,
    authorityLayer,
    Layer.mock(ReviewAccounts)({
      isReviewAccount: () =>
        options.reviewFails
          ? Effect.fail(
              new EffectDrizzleQueryError({
                query: "select 1",
                params: [],
                cause: Cause.fail(new Error("Synthetic review lookup failure")),
              })
            )
          : Effect.succeed(options.review ?? false),
    }),
    readersLayer,
    Logger.layer([logger]),
    options.role === "ordinary"
      ? Layer.empty
      : previewExternalProviders({
          binding: bindingFor(runtime),
          role,
          calendar,
          calendarResources,
          ...(options.dotypos !== false && {
            dotypos: Layer.succeed(DotyposService, service),
          }),
        }),
    statementOf(options, runtime, role),
    configured(
      options.role === "ordinary"
        ? { WORKSPACE_DEPLOYMENT_STAGE: "production" }
        : runtimeSettingsFor(runtimeFor(options.runtimePr ?? prNumber, role))
    )
  );
  const layer = StandaloneBackendHost.pipe(Layer.provideMerge(services));

  return {
    database,
    directoryLookups,
    dotyposRequests,
    layer,
    logged,
    sessionReads: () => sessionReads,
  };
};
