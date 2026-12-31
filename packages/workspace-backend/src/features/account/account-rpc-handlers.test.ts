import { expect, test } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import {
  CustomerAccountAccessError,
  customerAccountUnavailable,
} from "@deskohub/workspace-domain/features/account/customer-account";
import {
  AccountAccessRefused,
  AccountRpcs,
  layerCallerContextClient,
} from "@deskohub/workspace-rpc";
import { APIError } from "better-auth";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Cause, ConfigProvider, Effect, Layer, Logger, Option } from "effect";
import { RpcTest } from "effect/rpc";
import { SqlClient } from "effect/sql";
import { WorkspaceDatabase } from "../../db/database.service";
import {
  databaseClient,
  databasePostgresLayer,
} from "../../db/database-client";
import { WorkspaceDatabaseAdvisoryLock } from "../../db/postgres-advisory-lock";
import { CallerContextLive } from "../../workspace-rpc-handlers";
import { ReviewAccounts } from "../review-accounts/backend/review-accounts.repository";
import {
  AccountRpcHandlers,
  accountAccessRefused,
} from "./account-rpc-handlers";
import {
  AccountDeletionAuthority,
  type DeleteUserThroughBetterAuth,
} from "./auth/delete-account-endpoint";
import {
  RequireCustomerLive,
  WorkspaceSessionAuthority,
} from "./auth/rpc-session";

test.each([
  {
    error: new CustomerAccountAccessError({
      reason: "link-required",
      linkReason: "deletion-requested",
    }),
    expected: { reason: "link-required", linkReason: "deletion-requested" },
  },
  {
    error: customerAccountUnavailable("dotypos.customer-lookup"),
    expected: { reason: "unavailable", code: "dotypos.customer-lookup" },
  },
  {
    error: { _tag: "ConfigError" },
    expected: { reason: "unavailable" },
  },
])("classifies $error._tag for the website", ({ error, expected }) => {
  const refusal = accountAccessRefused(error);
  expect(refusal).toBeInstanceOf(AccountAccessRefused);
  expect(refusal).toMatchObject(expected);
});

// A pool that never connects: a signed-out caller is refused before any query.
const untouchedDatabase = Layer.merge(
  Layer.effect(
    WorkspaceDatabase,
    Effect.map(databaseClient, WorkspaceDatabase.make)
  ),
  Layer.effect(
    WorkspaceDatabaseAdvisoryLock,
    Effect.map(SqlClient.SqlClient, (client) =>
      WorkspaceDatabaseAdvisoryLock.make({ client, maxConnections: 1 })
    )
  )
).pipe(
  Layer.provide(
    databasePostgresLayer({
      connectionString: "postgres://127.0.0.1:1/synthetic",
      maxConnections: 1,
      applicationName: "account-rpc-handlers-test",
    })
  )
);

// The provider is configured but never asked: a signed-out caller stops first.
const syntheticDotyposConfig = ConfigProvider.layer(
  ConfigProvider.fromEnvRecord({
    DOTYPOS_API_URL: "https://dotypos.invalid",
    DOTYPOS_API_TIMEOUT: "1000",
    DOTYPOS_BRANCH_ID: "1",
    DOTYPOS_CLIENT_ID: "synthetic-client",
    DOTYPOS_CLIENT_SECRET: "synthetic-secret",
    DOTYPOS_CLOUD_ID: "1",
    DOTYPOS_EMPLOYEE_ID: "1",
    DOTYPOS_REFRESH_TOKEN: "synthetic-refresh",
  })
);

const accountClient = RpcTest.makeClient(AccountRpcs);

const signedOut = <A, E>(
  use: (client: Effect.Success<typeof accountClient>) => Effect.Effect<A, E>
) =>
  Effect.runPromise(
    accountClient.pipe(
      Effect.flatMap(use),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AccountRpcHandlers,
          CallerContextLive,
          RequireCustomerLive,
          layerCallerContextClient({
            correlationId: crypto.randomUUID(),
            locale: "cs-CZ",
            clientAddress: Option.none(),
            userAgent: Option.none(),
          })
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              untouchedDatabase,
              Layer.mock(ReviewAccounts, {}),
              syntheticDotyposConfig
            )
          )
        )
      )
    )
  );

test("answers a signed-out customer link without identifiers", async () => {
  const link = await signedOut((client) => client["Account.customerLink"]());
  expect(link).toEqual({ accountId: null, dotyposCustomerId: null });
});

test("refuses a signed-out locale preference save", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(client["Account.updateLocalePreference"]({ locale: "de-DE" }))
  );
  expect(failure).toMatchObject({
    _tag: "AccountAccessRefused",
    reason: "unauthenticated",
  });
});

test("refuses a signed-out ARES lookup before asking the registry", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(client["Account.lookupAresBusiness"]({ ico: "27074358" }))
  );
  expect(failure).toMatchObject({
    _tag: "AccountAccessRefused",
    reason: "unauthenticated",
  });
});

test("refuses a signed-out profile save at the customer middleware", async () => {
  const failure = await signedOut((client) =>
    Effect.flip(
      client["Account.updateProfile"]({
        phoneRegion: "CZ",
        profile: { firstName: "Fixture" },
      })
    )
  );
  expect(failure._tag).toBe("CallerUnauthenticated");
});

const sessionCookie = "__Secure-better-auth.session_token=synthetic-session";
const clearingCookie =
  "__Secure-better-auth.session_token=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax";

const verifiedSession = {
  user: {
    id: "synthetic-account",
    email: testEmailAddress("account-deletion"),
    emailVerified: true,
    name: "Synthetic customer",
    createdAt: new Date(0),
    updatedAt: new Date(0),
    deletionRequestedAt: null,
  },
};

/**
 * Deletes the account of a caller with `cookie` through the handler, against
 * a Better Auth instance whose delete-user call is `deleteUser`.
 */
const deleteAccount = (options: {
  readonly cookie?: string;
  readonly deletionRequested?: boolean;
  readonly deleteUser?: DeleteUserThroughBetterAuth;
}) => {
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => ({
      ...verifiedSession,
      user: {
        ...verifiedSession.user,
        deletionRequestedAt: options.deletionRequested ? new Date(0) : null,
      },
    }),
  });
  const authority =
    options.deleteUser === undefined
      ? Layer.empty
      : Layer.succeed(AccountDeletionAuthority, {
          deleteUser: options.deleteUser,
        });
  const anonymous = {
    correlationId: crypto.randomUUID(),
    locale: "cs-CZ",
    clientAddress: Option.none(),
    userAgent: Option.none(),
  } as const;
  return Effect.runPromise(
    RpcTest.makeClient(AccountRpcs).pipe(
      Effect.flatMap((client) => client["Account.deleteAccount"]()),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AccountRpcHandlers,
          CallerContextLive,
          RequireCustomerLive,
          layerCallerContextClient(
            options.cookie === undefined
              ? anonymous
              : { ...anonymous, cookie: options.cookie }
          )
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              untouchedDatabase,
              session,
              authority,
              Layer.mock(ReviewAccounts)({
                isReviewAccount: () => Effect.succeed(false),
              })
            )
          )
        )
      )
    )
  );
};

test("returns Better Auth's cookie-clearing Set-Cookie headers with a deletion", async () => {
  const forwarded: Array<string | null> = [];
  const result = await deleteAccount({
    cookie: sessionCookie,
    deleteUser: async (headers) => {
      forwarded.push(headers.get("cookie"));
      return new Headers([["set-cookie", clearingCookie]]);
    },
  });
  expect(forwarded).toEqual([sessionCookie]);
  expect(result).toEqual({
    result: {
      deletion: { status: "deleted" },
      setCookies: [clearingCookie],
      personAnonymisation: {
        reason: "deleted-account",
        accountId: "synthetic-account",
      },
    },
    invalidated: [],
  });
});

test("retries a deletion an earlier attempt left pending", async () => {
  const result = await deleteAccount({
    cookie: sessionCookie,
    deletionRequested: true,
    deleteUser: async () => new Headers([["set-cookie", clearingCookie]]),
  });
  expect(result.result).toEqual({
    deletion: { status: "deleted" },
    setCookies: [clearingCookie],
    personAnonymisation: {
      reason: "deleted-account",
      accountId: "synthetic-account",
    },
  });
});

test.each([
  {
    rejection: new APIError("BAD_REQUEST", { code: "SESSION_EXPIRED" }),
    status: "reauthentication-required",
  },
  {
    rejection: new APIError("FORBIDDEN", {
      code: "REVIEW_ACCOUNT_DELETION_REFUSED",
    }),
    status: "refused",
  },
  {
    rejection: new APIError("INTERNAL_SERVER_ERROR", { code: "PROVIDER" }),
    status: "failed",
  },
  { rejection: new Error("Synthetic failure"), status: "failed" },
])(
  "answers a rejected deletion as $status without cookies",
  async ({ rejection, status }) => {
    const result = await deleteAccount({
      cookie: sessionCookie,
      deleteUser: async () => {
        throw rejection;
      },
    });
    expect(result).toEqual({
      result: {
        deletion: { status },
        setCookies: [],
        personAnonymisation: null,
      },
      invalidated: [],
    });
  }
);

test("asks a signed-out caller to reauthenticate without deleting", async () => {
  let deletions = 0;
  const result = await deleteAccount({
    deleteUser: async () => {
      deletions += 1;
      return new Headers();
    },
  });
  expect(deletions).toBe(0);
  expect(result.result).toEqual({
    deletion: { status: "reauthentication-required" },
    setCookies: [],
    personAnonymisation: null,
  });
});

test("reports a retryable failure without the container's Better Auth", async () => {
  const result = await deleteAccount({ cookie: sessionCookie });
  expect(result.result).toEqual({
    deletion: { status: "failed" },
    setCookies: [],
    personAnonymisation: null,
  });
});

/**
 * The saved locale preference the handler answers for a caller with
 * `cookie`, over a session whose user the options fix, with how often the
 * session was read and the warnings logged.
 */
const savedLocalePreference = async (options: {
  readonly cookie?: string;
  readonly emailVerified?: boolean;
  readonly deletionRequested?: boolean;
  readonly review?: boolean;
  readonly locale?: string;
  readonly stale?: boolean;
  readonly sessionFails?: boolean;
}) => {
  let sessionReads = 0;
  const warnings: unknown[] = [];
  const session = Layer.succeed(WorkspaceSessionAuthority, {
    getSession: async () => {
      sessionReads += 1;
      if (options.sessionFails) throw new Error("Synthetic session failure");
      if (options.stale) return null;
      return {
        user: {
          ...verifiedSession.user,
          email: testEmailAddress("saved-locale-preference"),
          emailVerified: options.emailVerified ?? true,
          deletionRequestedAt: options.deletionRequested ? new Date(0) : null,
          locale: options.locale ?? "en-US",
        },
      };
    },
  });
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  const anonymous = {
    correlationId: crypto.randomUUID(),
    locale: "cs-CZ",
    clientAddress: Option.none(),
    userAgent: Option.none(),
  } as const;
  const preference = await Effect.runPromise(
    RpcTest.makeClient(AccountRpcs).pipe(
      Effect.flatMap((client) => client["Account.savedLocalePreference"]()),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AccountRpcHandlers,
          CallerContextLive,
          RequireCustomerLive,
          Logger.layer([logger]),
          layerCallerContextClient(
            options.cookie === undefined
              ? anonymous
              : { ...anonymous, cookie: options.cookie }
          )
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              untouchedDatabase,
              session,
              Layer.mock(ReviewAccounts)({
                isReviewAccount: () => Effect.succeed(options.review ?? false),
              })
            )
          )
        )
      )
    )
  );
  return { preference, sessionReads, warnings };
};

test("answers the saved preference from the call's one session read", async () => {
  const { preference, sessionReads, warnings } = await savedLocalePreference({
    cookie: sessionCookie,
  });
  expect(preference).toBe("en-US");
  expect(sessionReads).toBe(1);
  expect(warnings).toEqual([]);
});

test("keeps the saved locale preference while a deletion is pending", async () => {
  const { preference } = await savedLocalePreference({
    cookie: sessionCookie,
    deletionRequested: true,
    locale: "de-DE",
  });
  expect(preference).toBe("de-DE");
});

test("keeps a review account's saved locale preference", async () => {
  const { preference } = await savedLocalePreference({
    cookie: sessionCookie,
    review: true,
  });
  expect(preference).toBe("en-US");
});

test.each([
  { name: "a guest", options: {} },
  {
    name: "an unverified email",
    options: { cookie: sessionCookie, emailVerified: false },
  },
  { name: "a stale session", options: { cookie: sessionCookie, stale: true } },
  {
    name: "an unsupported saved locale",
    options: { cookie: sessionCookie, locale: "xx-XX" },
  },
])("answers no preference for $name without a warning", async ({ options }) => {
  const { preference, warnings } = await savedLocalePreference(options);
  expect(preference).toBeNull();
  expect(warnings).toEqual([]);
});

test("logs a failed session read and answers no preference", async () => {
  const { preference, warnings } = await savedLocalePreference({
    cookie: sessionCookie,
    sessionFails: true,
  });
  expect(preference).toBeNull();
  expect(warnings).toHaveLength(1);
});

/**
 * The signed-in boolean the handler answers for a caller with `cookie`, over a
 * session whose user and failure modes the options fix, with how often the
 * session was read and the warnings logged.
 */
const isSignedIn = async (options: {
  readonly cookie?: string;
  readonly email?: string;
  readonly emailVerified?: boolean;
  readonly deletionRequested?: boolean;
  readonly review?: boolean;
  readonly reviewFails?: boolean;
  readonly stale?: boolean;
  readonly sessionFailure?: unknown;
  readonly omitAuthority?: boolean;
}) => {
  let sessionReads = 0;
  const warnings: unknown[] = [];
  const session = options.omitAuthority
    ? Layer.empty
    : Layer.succeed(WorkspaceSessionAuthority, {
        getSession: async () => {
          sessionReads += 1;
          if (options.sessionFailure !== undefined) {
            throw options.sessionFailure;
          }
          if (options.stale) return null;
          return {
            user: {
              ...verifiedSession.user,
              email: options.email ?? testEmailAddress("account-signed-in"),
              emailVerified: options.emailVerified ?? true,
              deletionRequestedAt: options.deletionRequested
                ? new Date(0)
                : null,
            },
          };
        },
      });
  const logger = Logger.make(({ logLevel, message }) => {
    if (logLevel === "Warn") warnings.push(message);
  });
  const anonymous = {
    correlationId: crypto.randomUUID(),
    locale: "cs-CZ",
    clientAddress: Option.none(),
    userAgent: Option.none(),
  } as const;
  const signedIn = await Effect.runPromise(
    RpcTest.makeClient(AccountRpcs).pipe(
      Effect.flatMap((client) => client["Account.isSignedIn"]()),
      Effect.scoped,
      Effect.provide(
        Layer.mergeAll(
          AccountRpcHandlers,
          CallerContextLive,
          RequireCustomerLive,
          Logger.layer([logger]),
          layerCallerContextClient(
            options.cookie === undefined
              ? anonymous
              : { ...anonymous, cookie: options.cookie }
          )
        ).pipe(
          Layer.provide(
            Layer.mergeAll(
              untouchedDatabase,
              session,
              Layer.mock(ReviewAccounts)({
                isReviewAccount: () =>
                  options.reviewFails
                    ? Effect.fail(
                        new EffectDrizzleQueryError({
                          query: "select 1",
                          params: [],
                          cause: Cause.fail(
                            new Error("Synthetic review lookup failure")
                          ),
                        })
                      )
                    : Effect.succeed(options.review ?? false),
              })
            )
          )
        )
      )
    )
  );
  return { signedIn, sessionReads, warnings };
};

test("answers signed in as a boolean from the call's one session read", async () => {
  const { signedIn, sessionReads, warnings } = await isSignedIn({
    cookie: sessionCookie,
  });
  expect(signedIn).toBe(true);
  expect(sessionReads).toBe(1);
  expect(warnings).toEqual([]);
});

test("answers signed in while an account deletion is pending", async () => {
  const { signedIn, sessionReads, warnings } = await isSignedIn({
    cookie: sessionCookie,
    deletionRequested: true,
  });
  expect(signedIn).toBe(true);
  expect(sessionReads).toBe(1);
  expect(warnings).toEqual([]);
});

test("answers signed in for a review account session", async () => {
  const { signedIn, sessionReads, warnings } = await isSignedIn({
    cookie: sessionCookie,
    review: true,
  });
  expect(signedIn).toBe(true);
  expect(sessionReads).toBe(1);
  expect(warnings).toEqual([]);
});

test.each([
  { name: "a guest without cookies", options: {}, expectedReads: 0 },
  {
    name: "a non-session cookie",
    options: { cookie: "guest=synthetic" },
    expectedReads: 0,
  },
  {
    name: "an unverified email",
    options: { cookie: sessionCookie, emailVerified: false },
    expectedReads: 1,
  },
  {
    name: "a stale session",
    options: { cookie: sessionCookie, stale: true },
    expectedReads: 1,
  },
  {
    name: "a malformed session email",
    options: { cookie: sessionCookie, email: "not-an-email" },
    expectedReads: 1,
  },
])(
  "answers signed out for $name without a warning",
  async ({ options, expectedReads }) => {
    const { signedIn, sessionReads, warnings } = await isSignedIn(options);
    expect(signedIn).toBe(false);
    expect(sessionReads).toBe(expectedReads);
    expect(warnings).toEqual([]);
  }
);

test.each([
  {
    name: "a throwing session read",
    options: {
      cookie: sessionCookie,
      sessionFailure: new Error("Synthetic session failure"),
    },
  },
  {
    name: "a denied Better Auth APIError",
    options: {
      cookie: sessionCookie,
      sessionFailure: new APIError("FORBIDDEN", { code: "DENIED" }),
    },
  },
  {
    name: "a failing review account lookup",
    options: { cookie: sessionCookie, reviewFails: true },
  },
  {
    name: "a missing session authority",
    options: { cookie: sessionCookie, omitAuthority: true },
  },
])("logs $name and answers signed out", async ({ options }) => {
  const { signedIn, warnings } = await isSignedIn(options);
  expect(signedIn).toBe(false);
  expect(warnings).toHaveLength(1);
  expect(JSON.stringify(warnings)).not.toContain("Synthetic");
  expect(JSON.stringify(warnings)).not.toContain(sessionCookie);
});
