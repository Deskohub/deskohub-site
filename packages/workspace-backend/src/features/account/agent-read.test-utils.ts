import { DotyposService } from "@deskohub/dotypos";
import { makeInMemoryDotypos } from "@deskohub/dotypos/testing";
import { testEmailAddress } from "@deskohub/test-email";
import type { Caller } from "@deskohub/workspace-rpc";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import {
  Cause,
  Effect,
  Layer,
  Logger,
  Option,
  References,
  Schema,
} from "effect";
import { makeRecordingAdvisoryLock } from "../../db/postgres-advisory-lock.test-utils";
import { makeRecordingWorkspaceDatabase } from "../../db/recording-database.test-utils";
import { previewExternalProviders } from "../../shared/preview-external-providers";
import { makePreviewHarness } from "../../shared/preview-external-providers.test-utils";
import {
  bindingFor,
  configured,
  runtimeFor,
  runtimeSettingsFor,
} from "../../shared/preview-runtime.test-utils";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import { ContainerAccountReaders } from "./auth/container-auth";
import { WorkspaceSessionAuthority } from "./auth/rpc-session";
import {
  CustomerAgentAuthorizationError,
  customerAgentClientIdSchema,
} from "./backend/auth/customer-agent-authorization.service";

const createdAt = new Date("2026-01-01T00:00:00Z");
export const agentClientId = "https://agent.example/oauth/client.json";
const brandedClientId = Schema.decodeSync(customerAgentClientIdSchema)(
  agentClientId
);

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

type DirectoryOutcome =
  | { readonly kind: "found"; readonly name: string; readonly host?: string }
  | { readonly kind: "missing" }
  | { readonly kind: "unavailable" }
  | { readonly kind: "unconfigured" };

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
};

export const installedHost = async (
  prNumber: number,
  options: HostOptions = {}
) => {
  const adminAccountIds = new Set(
    (options.administratorLogins ?? []).map((login) => `account-${login}`)
  );
  const database = await makeRecordingWorkspaceDatabase((sql, params) => {
    if (sql.includes('"account_role_grants"')) {
      const accountId = String(params[0] ?? "");
      return adminAccountIds.has(accountId) ? [[accountId]] : [];
    }
    return [];
  });
  if (options.grantQueryFails)
    database.failNextQueriesWith(
      new Error("Synthetic grant lookup failure"),
      1
    );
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
  const directoryLookups: string[] = [];
  const logged: unknown[] = [];
  const logger = Logger.make(({ logLevel, message, fiber }) => {
    if (logLevel === "Warn" || logLevel === "Error") {
      const annotations = fiber.getRef(References.CurrentLogAnnotations);
      logged.push({ logLevel, message, annotations });
    }
  });

  const directoryOutcome: DirectoryOutcome = options.directory ?? {
    kind: "unconfigured",
  };

  const readersLayer =
    directoryOutcome.kind === "unconfigured"
      ? Layer.succeed(ContainerAccountReaders, null)
      : Layer.succeed(
          ContainerAccountReaders,
          ContainerAccountReaders.fromAuthority(
            {
              listPasskeys: () => Promise.resolve([]),
              getOAuthConsents: () => Promise.resolve([]),
            },
            {
              find: (clientId) =>
                Effect.suspend(() => {
                  directoryLookups.push(clientId);
                  if (directoryOutcome.kind === "unavailable") {
                    return Effect.fail(
                      new CustomerAgentAuthorizationError({
                        reason: "unavailable",
                      })
                    );
                  }
                  if (directoryOutcome.kind === "missing") {
                    return Effect.succeed(Option.none());
                  }
                  return Effect.succeed(
                    Option.some({
                      clientId: brandedClientId,
                      name: directoryOutcome.name,
                      ...(directoryOutcome.host !== undefined && {
                        host: directoryOutcome.host,
                      }),
                    })
                  );
                }),
            }
          )
        );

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

  const layer = Layer.mergeAll(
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
    configured({
      ...runtimeSettingsFor(runtimeFor(options.runtimePr ?? prNumber, role)),
    })
  );

  return {
    database,
    directoryLookups,
    dotyposRequests,
    layer,
    logged,
    sessionReads: () => sessionReads,
  };
};
