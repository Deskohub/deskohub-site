import { testEmailAddress } from "@deskohub/test-email";
import "@/shared/testing/workspace-test-env";

import { drizzleAdapter } from "@better-auth/drizzle-adapter/relations-v2";
import type { Passkey } from "@better-auth/passkey";
import { nativeAppOrigin } from "@deskohub/workspace-domain/features/account/native-app";
import type {
  Account,
  RateLimit,
  Session,
  User,
  Verification,
} from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { EffectDrizzleQueryError } from "drizzle-orm/effect-core";
import { Cause, Effect, Predicate } from "effect";
import * as SqlError from "effect/sql/SqlError";
import type { Pool, QueryConfig } from "pg";
import { makeAuthDatabase } from "@/db/auth-database-client";
import { drizzleAuthTables } from "@/db/schema/auth";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import {
  connectWorkspacePostgresTestDatabase,
  requireTestDatabase,
  type WorkspacePostgresTestDatabase,
} from "@/shared/testing/workspace-postgres-test-database.test-utils";
import { captureWorkspaceLogs } from "@/shared/testing/workspace-telemetry.test-utils";
import { ensureCustomerAccount } from "../customer-account.repository";
import type { AuthHookServiceOverrides } from "./auth-hook-services.test-utils";
import type {
  MagicLinkSendFunction,
  SignInEmail,
  WorkspaceAuthConfig,
} from "./auth-server";

/**
 * The Workspace Better Auth instance under test, against the migrated
 * disposable Postgres when one is configured or an in-memory store, with the
 * HTTP helpers its handler tests share.
 */

/** The Workspace logs the auth handler's runs send. */
export const workspaceLogs = captureWorkspaceLogs();

// Imported after the instrumentation mock: the hooks' capabilities load the
// Workspace runner, which reads the logger provider when it loads.
const { makeWorkspaceAuth } = await import("./auth-server");
const { memoryAuthHookServices, postgresAuthHookServices } = await import(
  "./auth-hook-services.test-utils"
);
export const { testAccountDeletion, unavailableFlag, unbuildableFlagProvider } =
  await import("./auth-hook-services.test-utils");

export const testDatabase = await connectWorkspacePostgresTestDatabase();

export const SECRET_V1 = Buffer.alloc(48, 21).toString("base64url");
export const SECRET_V2 = Buffer.alloc(48, 22).toString("base64url");
export const HOST = "workspace.test";

export interface CapturedMagicLink {
  readonly email: string;
  readonly url: string;
  readonly token: string;
  readonly code?: string;
  readonly metadata?: SignInEmail["metadata"];
}

export const sentMagicLink = (links: readonly CapturedMagicLink[], index = 0) =>
  requireValue(links[index], `sent magic link ${index + 1}`);

export type TestAuth = ReturnType<typeof makeTestAuth>;

/** The Postgres adapter, on the migrated disposable database by default. */
export const buildDatabaseAdapter = (
  pool = requireTestDatabase(testDatabase).pool
) =>
  drizzleAdapter(makeAuthDatabase(pool), {
    provider: "pg",
    schema: drizzleAuthTables,
    schemaName: "auth",
  });

export type TestAuthOptions = AuthHookServiceOverrides & {
  /**
   * The migrated database the logins and their Workspace records live in,
   * the configured test database by default. A suite database keeps them
   * beside the suite's other rows.
   */
  readonly postgres?: WorkspacePostgresTestDatabase;
  /** Another store; its logins keep no Workspace records. */
  readonly database?: WorkspaceAuthConfig["database"];
  readonly secrets?: { readonly version: number; readonly value: string }[];
  readonly sentLinks?: CapturedMagicLink[];
  readonly accountDeletion?: WorkspaceAuthConfig["accountDeletion"];
  readonly nativeAppLinkOrigin?: WorkspaceAuthConfig["nativeAppLinkOrigin"];
  readonly passkeyRelyingParty?: WorkspaceAuthConfig["passkeyRelyingParty"];
  readonly clientMetadataTransport?: WorkspaceAuthConfig["clientMetadataTransport"];
  readonly reviewAccountCredentials?: WorkspaceAuthConfig["reviewAccountCredentials"];
  readonly googleSignIn?: WorkspaceAuthConfig["googleSignIn"] | undefined;
};

/**
 * The real durable-account creation against the migrated disposable database,
 * which an adapter wrapping the Postgres one needs before every login insert.
 */
export const realCreateCustomerAccount: NonNullable<
  TestAuthOptions["createCustomerAccount"]
> = (accountId) =>
  ensureCustomerAccount(accountId).pipe(
    Effect.provide(requireTestDatabase(testDatabase).layer)
  );

/** A database failure the sign-in capture sees. */
export const captureFailure = () =>
  new EffectDrizzleQueryError({
    query: 'update "auth"."user" set "locale"',
    params: [],
    cause: Cause.fail(
      new SqlError.SqlError({
        reason: new SqlError.ConstraintError({
          cause: new Error("synthetic constraint violation"),
          message: "synthetic constraint violation",
          operation: "execute",
        }),
      })
    ),
  });

export const makeTestAuth = (options: TestAuthOptions = {}) => {
  const sendMagicLink: MagicLinkSendFunction = (data) => {
    options.sentLinks?.push(data);
  };
  const postgres = options.postgres ?? testDatabase;
  return makeWorkspaceAuth({
    database:
      options.database ??
      buildDatabaseAdapter(requireTestDatabase(postgres).pool),
    secrets: options.secrets ?? [{ version: 1, value: SECRET_V1 }],
    allowedHosts: [HOST],
    nativeAppLinkOrigin: options.nativeAppLinkOrigin ?? `https://${HOST}`,
    passkeyRelyingParty: options.passkeyRelyingParty ?? {
      rpID: HOST,
      origins: [`https://${HOST}`],
    },
    customerMcpResource: `https://${HOST}/api/mcp`,
    clientMetadataTransport: options.clientMetadataTransport,
    httpsOnly: true,
    reviewAccountCredentials: options.reviewAccountCredentials ?? [],
    googleSignIn: options.googleSignIn,
    sendMagicLink,
    // The real capabilities need the migrated disposable Postgres behind the
    // default store; any other store gets capabilities that keep no
    // Workspace records.
    services:
      postgres && !options.database
        ? postgresAuthHookServices(postgres, options)
        : memoryAuthHookServices(options),
    accountDeletion: options.accountDeletion ?? testAccountDeletion(),
  });
};

type MemoryAuthStore = {
  readonly user: User[];
  readonly session: Session[];
  readonly account: Account[];
  readonly verification: Verification[];
  readonly rateLimit: RateLimit[];
  readonly passkey: Passkey[];
  readonly oauthClient: unknown[];
  readonly oauthResource: unknown[];
  readonly oauthClientResource: unknown[];
  readonly oauthRefreshToken: unknown[];
  readonly oauthAccessToken: unknown[];
  readonly oauthConsent: unknown[];
  readonly oauthClientAssertion: unknown[];
};

/**
 * An empty in-memory store with every model the Workspace instance uses. The
 * OAuth provider seeds the MCP resource when the instance starts, so the
 * store needs its models even in tests that never authorize an agent.
 */
export const makeMemoryAuthStore = (): MemoryAuthStore => ({
  user: [],
  session: [],
  account: [],
  verification: [],
  rateLimit: [],
  passkey: [],
  oauthClient: [],
  oauthResource: [],
  oauthClientResource: [],
  oauthRefreshToken: [],
  oauthAccessToken: [],
  oauthConsent: [],
  oauthClientAssertion: [],
});

export const makeMemoryTestAuth = (
  options: Omit<TestAuthOptions, "database"> = {}
) => {
  const store = makeMemoryAuthStore();
  const auth = makeTestAuth({
    ...options,
    database: memoryAdapter(store),
  });
  return { auth, store };
};

export const callHandler = (
  auth: TestAuth,
  path: string,
  init: RequestInit = {}
) => {
  const headers = new Headers(init.headers);
  if (!headers.has("origin")) {
    headers.set("origin", `https://${HOST}`);
  }
  if (!headers.has("x-vercel-forwarded-for")) {
    headers.set("x-vercel-forwarded-for", "192.0.2.1");
  }
  return auth.handler(
    new Request(`https://${HOST}/api/auth${path}`, { ...init, headers })
  );
};

/**
 * Calls the handler as the native app's Better Auth Expo client does: no
 * browser `Origin` header, and the app scheme in `expo-origin`, which the
 * Expo server plugin turns into the origin. Pass `null` to send neither.
 */
export const callNativeHandler = (
  auth: TestAuth,
  path: string,
  init: RequestInit = {},
  expoOrigin: string | null = nativeAppOrigin
) => {
  const headers = new Headers(init.headers);
  if (!headers.has("x-vercel-forwarded-for")) {
    headers.set("x-vercel-forwarded-for", "192.0.2.1");
  }
  if (expoOrigin !== null) headers.set("expo-origin", expoOrigin);
  return auth.handler(
    new Request(`https://${HOST}/api/auth${path}`, { ...init, headers })
  );
};

const ipBlockSize = 4096;
const ipBlockCount = 4096;

/**
 * `bun test --parallel` evaluates this module afresh for every test file, and
 * all of them share the test database's rate-limit rows, which Better Auth
 * keys by client address. A database sequence gives each instance its own
 * block, so no two test files, and no two runs against one database, send
 * from the same address. Without a test database, rate limits stay in each
 * file's memory and one block serves every file.
 */
const allocateIpBlock = async () => {
  if (!testDatabase) return 0;
  await testDatabase.pool.query(`do $$ begin
    perform pg_advisory_xact_lock(hashtext('workspace_test_ip_block'));
    create sequence if not exists workspace_test_ip_block;
  end $$`);
  const { rows } = await testDatabase.pool.query<{ block: string }>(
    `select nextval('workspace_test_ip_block') % ${ipBlockCount} as block`
  );
  return Number(requireValue(rows[0], "allocated IP block").block);
};

const ipBlock = await allocateIpBlock();
let ipCounter = 0;
/**
 * A private IPv4 address in 10.0.0.0/8 that no other request sent, whatever
 * test file or run against the same database sent it.
 */
export const uniqueIp = () => {
  ipCounter += 1;
  if (ipCounter >= ipBlockSize) {
    throw new Error(
      `A test file sent ${ipBlockSize - 1} requests from unique addresses; raise ipBlockSize.`
    );
  }
  const address = ipBlock * ipBlockSize + ipCounter;
  return `10.${address >> 16}.${(address >> 8) & 0xff}.${address & 0xff}`;
};

const runCustomerPrefix = Math.floor(Math.random() * 900000) + 100000;
let customerCounter = 0;
export const uniqueDotyposCustomerId = () => {
  customerCounter += 1;
  return `${runCustomerPrefix}${customerCounter}`;
};

export const uniqueEmail = (label: string) =>
  testEmailAddress(`${label}-${crypto.randomUUID()}`);
export const signInForMagicLink = (
  auth: TestAuth,
  email: string,
  callbackURL?: string,
  ip: string = uniqueIp()
) =>
  callHandler(auth, "/sign-in/magic-link", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vercel-forwarded-for": ip,
    },
    body: JSON.stringify(callbackURL ? { email, callbackURL } : { email }),
  });

export const getSessionCookie = (response: Response) =>
  response.headers
    .getSetCookie()
    .find((cookie) => cookie.includes("session_token="));

export const cookieJar = (setCookie: string) =>
  requireValue(setCookie.split(";")[0], "cookie name and value");

export const sessionCookieHeader = (response: Response) =>
  cookieJar(requireValue(getSessionCookie(response), "session cookie"));

export const userIdForEmail = async (
  email: string,
  postgres = requireTestDatabase(testDatabase)
) => {
  const result = await postgres.pool.query<{ id: string }>(
    `select id from auth."user" where email = $1`,
    [email]
  );
  return result.rows[0]?.id;
};

export const linkAccount = async (
  userId: string,
  dotyposCustomerId: string,
  postgres = requireTestDatabase(testDatabase)
) => {
  await postgres.pool.query(
    `update customer_accounts set dotypos_customer_id = $2 where id = $1`,
    [userId, dotyposCustomerId]
  );
};

const verifyLinkPath = (link: CapturedMagicLink) =>
  link.url.slice(`https://${HOST}/api/auth`.length);

export const verifyMagicLink = (
  auth: TestAuth,
  link: CapturedMagicLink,
  ip: string = uniqueIp()
) =>
  callHandler(auth, verifyLinkPath(link), {
    headers: { "x-vercel-forwarded-for": ip },
  });

/**
 * The pool, recording the SQL of every query it runs. A query whose SQL
 * `failing` matches rejects with a node-postgres read timeout instead.
 */
export const observedPool = (pool: Pool) => {
  const queries: string[] = [];
  const observed = {
    queries,
    failing: (_sql: string) => false,
  };
  const query = (config: string | QueryConfig, values?: unknown[]) => {
    const sql = Predicate.isString(config) ? config : config.text;
    observed.queries.push(sql);
    return observed.failing(sql)
      ? Promise.reject(new Error("Query read timeout"))
      : pool.query(config, values);
  };
  const proxy = new Proxy(pool, {
    get: (target, property) => {
      if (property === "query") return query;
      const value = Reflect.get(target, property, target);
      return Predicate.isFunction(value) ? value.bind(target) : value;
    },
  });
  return { pool: proxy, observed };
};
