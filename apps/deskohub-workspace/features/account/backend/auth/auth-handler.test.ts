import "@/shared/testing/workspace-test-env";

import { describe, expect, setSystemTime, spyOn, test } from "bun:test";
import {
  DotyposCustomerIdSchema,
  DotyposCustomerSchema,
  DotyposUncertain,
} from "@deskohub/dotypos";
import { betterAuthMagicLinkOptions } from "@deskohub/workspace-backend/features/account/auth/auth-options";
import {
  CustomerAvatarAssets,
  CustomerAvatarProviderError,
  type CustomerAvatarUnavailableError,
} from "@deskohub/workspace-backend/features/account/backend/customer-avatar-assets";
import { SavedCardService } from "@deskohub/workspace-backend/features/account/backend/saved-card/saved-card.service";
import { betterAuth } from "better-auth";
import { memoryAdapter } from "better-auth/adapters/memory";
import { Context, Deferred, Effect, Fiber, Layer, Schema } from "effect";
import { SqlClient } from "effect/sql";
import { WorkspaceDatabase } from "@/db/database.service";
import {
  WorkspaceDatabaseAdvisoryLock,
  withPostgresAdvisoryLocks,
} from "@/db/postgres-advisory-lock";
import { NoReservationInvitees } from "@/features/reservation-invitees/backend/reservation-invitees.test-utils";
import { ReviewAccounts } from "@/features/review-accounts";
import { BotDetectedError } from "@/shared/backend/bot-protection/bot-protection.service";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { workspaceFixtures } from "@/shared/testing/workspace-fixtures.test-utils";
import { requireTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  encodeAuthCallbackReturn,
  getAuthCallbackPath,
  readAuthCallbackReturnTo,
  signInCallbackReturnParam,
} from "../../routes";
import { AnalyticsPersonAnonymisation } from "../analytics-person-anonymisation";
import { CustomerAccountRepository } from "../customer-account.repository";
import { CustomerAccountDeletionService } from "../customer-account-deletion";
import { CustomerAccountLinkRepository } from "../customer-account-link.repository";
import { waitForAccountAdvisoryLockWait } from "../customer-account-lock.test-utils";
import { CustomerAccountSections } from "../customer-account-sections";
import { CustomerAuthentication } from "../customer-authentication.service";
import { CustomerDotyposAdapter } from "../customer-dotypos-adapter.service";
import {
  type CapturedMagicLink,
  callHandler,
  callNativeHandler,
  captureFailure,
  getSessionCookie,
  HOST,
  linkAccount,
  makeMemoryAuthStore,
  makeMemoryTestAuth,
  makeTestAuth,
  SECRET_V1,
  SECRET_V2,
  sentMagicLink,
  sessionCookieHeader,
  signInForMagicLink,
  type TestAuth,
  testAccountDeletion,
  testDatabase,
  uniqueDotyposCustomerId,
  uniqueEmail,
  uniqueIp,
  userIdForEmail,
  verifyMagicLink,
  workspaceLogs,
} from "./auth-handler.test-utils";

test("session and discovery reads leave the rate-limit store untouched", async () => {
  const { auth, store } = makeMemoryTestAuth();
  const response = await callHandler(auth, "/get-session");
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("null");
  await callNativeHandler(auth, "/get-session", {
    headers: { cookie: "__Secure-better-auth.session_token=invalid" },
  });
  for (const path of [
    "/.well-known/oauth-authorization-server/api/auth",
    "/.well-known/oauth-protected-resource",
    "/.well-known/oauth-protected-resource/api/mcp",
    "/api/auth/.well-known/oauth-authorization-server",
  ]) {
    const discovery = await auth.handler(new Request(`https://${HOST}${path}`));
    expect(discovery.status).toBe(200);
  }
  expect(store.rateLimit).toHaveLength(0);
});

test.each([
  ["/sign-in/email", 10],
  ["/sign-in/email-otp", 10],
  ["/sign-in/magic-link", 5],
  ["/sign-in/social", 10],
  ["/magic-link/verify", 5],
  ["/callback/google", 10],
  ["/native-handoff/mint", 10],
  ["/native-handoff/exchange", 10],
  ["/sign-in-attempt/status", 30],
  ["/passkey/generate-authenticate-options", 30],
  ["/passkey/verify-authentication", 10],
  ["/passkey/generate-register-options", 10],
  ["/passkey/verify-registration", 10],
  ["/passkey/update-passkey", 20],
  ["/passkey/delete-passkey", 20],
  ["/oauth2/token", 20],
  ["/oauth2/authorize", 30],
  ["/oauth2/revoke", 30],
  ["/oauth2/introspect", 100],
  ["/sign-out", 100],
  ["/list-sessions", 100],
  ["/get-session/other", 100],
  ["/.well-known/other", 100],
] as const)("keeps the database limit on %s at %i", async (path, limit) => {
  const { auth, store } = makeMemoryTestAuth();
  // Even a refused request has to spend the caller's budget. Move the
  // counter to the last allowed request without flooding each endpoint.
  const send = () => callHandler(auth, path, { method: "POST" });
  await send();
  const bucket = requireValue(store.rateLimit[0], "rate-limit bucket");
  bucket.count = limit - 1;
  expect((await send()).status).not.toBe(429);
  expect((await send()).status).toBe(429);
});

const database = () => requireTestDatabase(testDatabase);

const SessionUser = Schema.Struct({ email: Schema.String });
const decodeSessionEmail = Schema.decodeUnknownSync(
  Schema.Struct({ user: SessionUser })
);

const decodeVerifiedSession = Schema.decodeUnknownSync(
  Schema.Struct({
    user: Schema.Struct({
      ...SessionUser.fields,
      emailVerified: Schema.Boolean,
    }),
  })
);

const makeFailingVerificationDatabase = (
  email: string,
  sessionToken: string
) => {
  const baseDatabase = memoryAdapter(makeMemoryAuthStore());

  return (options: Parameters<typeof baseDatabase>[0]) => {
    const adapter = baseDatabase(options);
    return {
      ...adapter,
      create: async (input: Parameters<typeof adapter.create>[0]) => {
        if (input.model === "verification") {
          throw Object.assign(
            new Error("synthetic verification insert failure"),
            {
              query:
                "insert into auth.verification (email, token) values ($1, $2)",
              params: [email, sessionToken],
            }
          );
        }
        return adapter.create(input);
      },
    };
  };
};

type ExpireCustomer = Context.Service.Shape<
  typeof CustomerDotyposAdapter
>["expireCustomer"];

const expireDotyposCustomer: ExpireCustomer = (customerId) =>
  Effect.succeedSome(
    Schema.decodeSync(DotyposCustomerSchema)({
      id: customerId,
      _cloudId: "cloud",
      firstName: "Smazaná",
      lastName: "Zákaznice",
      points: "0",
      flags: "0",
      display: true,
      deleted: true,
    })
  );

const makeTestDeletionLayers = (
  expireCustomer: ExpireCustomer,
  destroyAvatar: () => Effect.Effect<
    void,
    CustomerAvatarProviderError | CustomerAvatarUnavailableError
  > = () => Effect.void
) => {
  const databaseLayer = Layer.succeed(
    WorkspaceDatabase,
    WorkspaceDatabase.make(database().db)
  );
  const links = CustomerAccountLinkRepository.Default.pipe(
    Layer.provide(databaseLayer)
  );
  return CustomerAccountDeletionService.Default.pipe(
    Layer.provide(
      Layer.mergeAll(
        links,
        Layer.mergeAll(
          CustomerAccountRepository.Default,
          ReviewAccounts.Default
        ).pipe(Layer.provide(databaseLayer)),
        // Deletion's section reads no session.
        CustomerAccountSections.Default.pipe(
          Layer.provide(
            Layer.mergeAll(
              links,
              Layer.mock(CustomerAuthentication, {}),
              WorkspaceDatabaseAdvisoryLock.makeLayer(database().databasePool)
            )
          )
        ),
        Layer.mock(SavedCardService)({
          prepareDeletion: Effect.void,
          deactivateAllForDeletion: Effect.void,
        }),
        NoReservationInvitees,
        Layer.mock(CustomerDotyposAdapter, { expireCustomer }),
        Layer.mock(CustomerAvatarAssets, { destroy: destroyAvatar }),
        Layer.mock(AnalyticsPersonAnonymisation, {
          anonymiseDeletedAccount: () => Effect.void,
        })
      )
    )
  );
};

test("reports auth handler failures without logging provider data", async () => {
  const email = uniqueEmail("verification-failure");
  const sessionToken = `synthetic-session-token-${crypto.randomUUID()}`;
  const auth = makeTestAuth({
    database: makeFailingVerificationDatabase(email, sessionToken),
  });
  const consoleError = spyOn(console, "error").mockImplementation(
    () => undefined
  );
  const consoleLog = spyOn(console, "log").mockImplementation(() => undefined);
  const consoleWarn = spyOn(console, "warn").mockImplementation(
    () => undefined
  );

  workspaceLogs.reset();

  try {
    const authContext = await auth.$context;
    authContext.logger.error("synthetic internal provider failure", {
      email,
      sessionToken,
    });

    const response = await signInForMagicLink(auth, email);
    const body = await response.text();
    await new Promise((resolve) => setTimeout(resolve, 10));

    const captured = JSON.stringify(
      [
        ...consoleError.mock.calls,
        ...consoleLog.mock.calls,
        ...consoleWarn.mock.calls,
        ...workspaceLogs.records(),
      ],
      (_key, value) =>
        value instanceof Error
          ? { ...value, message: value.message, name: value.name }
          : value
    );

    expect(response.status).toBe(500);
    expect(body).toBe(JSON.stringify({ message: "Internal Server Error" }));
    expect(captured).not.toContain(email);
    expect(captured).not.toContain(sessionToken);
    expect(captured).not.toContain("synthetic verification insert failure");
    expect(captured).not.toContain("synthetic internal provider failure");
    expect(captured).not.toContain("/api/auth/sign-in/magic-link");
    expect(captured).not.toContain("insert into auth.verification");
    expect(captured).not.toContain("query");
    expect(captured).not.toContain("params");
    expect(workspaceLogs.records()).toHaveLength(1);
    expect(workspaceLogs.records()[0]).toMatchObject({
      attributes: {
        boundary: "route",
        operation: "account.auth.handler",
      },
      body: ["Better Auth request failed.", '{"code":"account.auth.handler"}'],
    });
  } finally {
    consoleError.mockRestore();
    consoleLog.mockRestore();
    consoleWarn.mockRestore();
  }
});

const sha256Base64Url = async (value: string) =>
  Buffer.from(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))
  ).toString("base64url");

test("stores neither the emailed magic-link token nor its plain digest", async () => {
  const sentLinks: CapturedMagicLink[] = [];
  const { auth, store } = makeMemoryTestAuth({ sentLinks });

  await signInForMagicLink(auth, uniqueEmail("token-storage"));

  const rawToken = sentMagicLink(sentLinks).token;
  const stored = store.verification.map(({ identifier }) => identifier);
  expect(stored).toHaveLength(1);
  // The token is hashed before the verification identifier is hashed again,
  // so neither the emailed token nor a single digest of it is stored.
  expect(stored).not.toContain(rawToken);
  expect(stored).not.toContain(await sha256Base64Url(rawToken));
});

test("sends an expired link to the same rejected-link callback as a replayed one", async () => {
  // A browser cannot wait out the real ten-minute expiry, so this proves an
  // expired link lands on the callback's rejected-link card, with the same
  // URL as a replayed link and the return target its new sign-in keeps.
  const sentLinks: CapturedMagicLink[] = [];
  const { auth } = makeMemoryTestAuth({ sentLinks });
  const returnTo =
    "/cs-CZ/reservation/cowork?entryTier=open-space&date=2026-12-01&coffee=false";
  const callbackURL = `/cs-CZ/auth/callback?${signInCallbackReturnParam}=${encodeAuthCallbackReturn(returnTo)}`;
  await signInForMagicLink(auth, uniqueEmail("expired-link"), callbackURL);
  await signInForMagicLink(auth, uniqueEmail("replayed-link"), callbackURL);
  const [expiring, replayed] = sentLinks;
  const firstUse = await verifyMagicLink(
    auth,
    requireValue(replayed, "replayed magic link")
  );
  expect(getSessionCookie(firstUse)).toBeDefined();

  try {
    setSystemTime(
      new Date(Date.now() + (betterAuthMagicLinkOptions.expiresIn + 1) * 1000)
    );
    const expired = await verifyMagicLink(
      auth,
      requireValue(expiring, "expiring magic link")
    );
    const replay = await verifyMagicLink(
      auth,
      requireValue(replayed, "replayed magic link")
    );

    expect(getSessionCookie(expired)).toBeUndefined();
    expect(expired.status).toBe(302);
    expect(expired.headers.get("location")).toBe(
      replay.headers.get("location")
    );
    const location = new URL(expired.headers.get("location") ?? "");
    expect(location.origin).toBe(`https://${HOST}`);
    expect(location.pathname).toBe("/cs-CZ/auth/callback");
    expect(location.searchParams.get("error")).toBe("INVALID_TOKEN");
    expect(
      readAuthCallbackReturnTo(
        location.searchParams.get(signInCallbackReturnParam)
      )
    ).toBe(returnTo);
  } finally {
    setSystemTime();
  }
});

const requestNativeMagicLink = (auth: TestAuth, callbackURL: string) =>
  callNativeHandler(auth, "/sign-in/magic-link", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vercel-forwarded-for": uniqueIp(),
    },
    body: JSON.stringify({ email: uniqueEmail("native-link"), callbackURL }),
  });

test("returns a magic-link sign-in the app started to the app with its session", async () => {
  const sentLinks: CapturedMagicLink[] = [];
  const { auth } = makeMemoryTestAuth({ sentLinks });

  expect(
    (await requestNativeMagicLink(auth, "deskohub://account")).status
  ).toBe(200);
  // The customer opens the emailed link in a browser; the Expo plugin hands
  // the session cookie to the app in the scheme redirect.
  const verified = await verifyMagicLink(auth, sentMagicLink(sentLinks));

  expect(verified.status).toBe(302);
  const location = verified.headers.get("location") ?? "";
  expect(location.startsWith("deskohub://account?")).toBe(true);
  expect(
    new URLSearchParams(location.slice(location.indexOf("?"))).get("cookie")
  ).toContain(sessionCookieHeader(verified));
});

test("refuses a magic-link sign-in that returns to an untrusted app scheme", async () => {
  const sentLinks: CapturedMagicLink[] = [];
  const { auth } = makeMemoryTestAuth({ sentLinks });

  expect((await requestNativeMagicLink(auth, "evil://account")).status).toBe(
    403
  );
  expect(sentLinks).toHaveLength(0);
});

test("returns a web app sign-in to its /app/ path without handing out the cookie", async () => {
  const sentLinks: CapturedMagicLink[] = [];
  const { auth } = makeMemoryTestAuth({ sentLinks });
  const returnTo = "/app/account";
  const callbackURL = `/cs-CZ/auth/callback?${signInCallbackReturnParam}=${encodeAuthCallbackReturn(returnTo)}`;

  for (const callback of [returnTo, callbackURL]) {
    await signInForMagicLink(auth, uniqueEmail("app-link"), callback);
  }
  const [direct, throughSite] = sentLinks;

  const directVerified = await verifyMagicLink(
    auth,
    requireValue(direct, "direct magic link")
  );
  expect(directVerified.headers.get("location")).toBe(
    `https://${HOST}${returnTo}`
  );
  expect(getSessionCookie(directVerified)).toBeDefined();

  const siteVerified = await verifyMagicLink(
    auth,
    requireValue(throughSite, "site callback magic link")
  );
  const location = new URL(
    siteVerified.headers.get("location") ?? "",
    `https://${HOST}`
  );
  expect(location.searchParams.has("cookie")).toBe(false);
  expect(
    readAuthCallbackReturnTo(
      location.searchParams.get(signInCallbackReturnParam)
    )
  ).toBe(returnTo);
});

test("lets the app verify an /app/ magic link itself, with no BotID check", async () => {
  // The /app/ web bundle sends the BotID-screened email on the site; the app
  // then verifies the link from its App Link with its own headers.
  const store = makeMemoryAuthStore();
  const sentLinks: CapturedMagicLink[] = [];
  const sender = makeTestAuth({ database: memoryAdapter(store), sentLinks });
  const appAuth = makeTestAuth({
    database: memoryAdapter(store),
    verifyHuman: () =>
      Effect.fail(
        new BotDetectedError({
          message: "Automated request detected",
          reason: "unverified_bot",
        })
      ),
  });
  const returnTo = "/app/sign-in/complete";
  const email = uniqueEmail("app-link-native");

  expect((await requestNativeMagicLink(appAuth, returnTo)).status).toBe(403);
  expect((await signInForMagicLink(sender, email, returnTo)).status).toBe(200);
  const verified = await callNativeHandler(
    appAuth,
    sentMagicLink(sentLinks).url.slice(`https://${HOST}/api/auth`.length)
  );

  expect(verified.status).toBe(302);
  expect(verified.headers.get("location")).toBe(`https://${HOST}${returnTo}`);
  const session = await callNativeHandler(appAuth, "/get-session", {
    headers: { cookie: sessionCookieHeader(verified) },
  });
  expect(decodeSessionEmail(await session.json()).user.email).toBe(
    email.toLowerCase()
  );
});

test("accepts an /app/ callback, direct or through the site callback, from the app", async () => {
  const sentLinks: CapturedMagicLink[] = [];
  const { auth } = makeMemoryTestAuth({ sentLinks });
  const returnTo = "/app/account";

  for (const callbackURL of [
    returnTo,
    getAuthCallbackPath("cs-CZ", { returnTo }),
  ]) {
    expect((await requestNativeMagicLink(auth, callbackURL)).status).toBe(200);
  }
  const [direct, throughSite] = sentLinks;
  expect(
    (
      await callNativeHandler(
        auth,
        requireValue(direct, "direct magic link").url.slice(
          `https://${HOST}/api/auth`.length
        )
      )
    ).headers.get("location")
  ).toBe(`https://${HOST}${returnTo}`);
  const siteLocation = new URL(
    (
      await callNativeHandler(
        auth,
        requireValue(throughSite, "site callback magic link").url.slice(
          `https://${HOST}/api/auth`.length
        )
      )
    ).headers.get("location") ?? "",
    `https://${HOST}`
  );
  expect(siteLocation.searchParams.has("cookie")).toBe(false);
  expect(
    readAuthCallbackReturnTo(
      siteLocation.searchParams.get(signInCallbackReturnParam)
    )
  ).toBe(returnTo);
});

test("keeps the site callback on the site; the Expo plugin returns app sign-ins", () => {
  expect(
    readAuthCallbackReturnTo(encodeAuthCallbackReturn("deskohub://account"))
  ).toBeUndefined();
});

const postJson = (
  auth: TestAuth,
  path: string,
  body: Readonly<Record<string, string>>
) =>
  callHandler(auth, path, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  });

test("rejects password sign-up and sign-in", async () => {
  const { auth, store } = makeMemoryTestAuth();
  const password = "synthetic-password-1234";
  const signUpEmail = uniqueEmail("password-sign-up");

  const signUp = await postJson(auth, "/sign-up/email", {
    email: signUpEmail,
    password,
    name: "Synthetic Customer",
  });
  expect(signUp.ok).toBe(false);
  expect(store.user).toHaveLength(0);

  // A password account created by a password-enabled instance on the same
  // store must still be refused by the Workspace instance.
  const email = uniqueEmail("password-sign-in");
  await betterAuth({
    database: memoryAdapter(store),
    emailAndPassword: { enabled: true },
    logger: { disabled: true },
    secret: SECRET_V1,
  }).api.signUpEmail({
    body: { email, password, name: "Synthetic Customer" },
  });
  store.session.length = 0;

  const signIn = await postJson(auth, "/sign-in/email", { email, password });
  expect(signIn.ok).toBe(false);
  expect(getSessionCookie(signIn)).toBeUndefined();
  expect(store.session).toHaveLength(0);
});

test("reads the session and revokes it on sign-out", async () => {
  const sentLinks: CapturedMagicLink[] = [];
  const { auth } = makeMemoryTestAuth({ sentLinks });
  const email = uniqueEmail("session-sign-out");

  await signInForMagicLink(auth, email);
  const verified = await verifyMagicLink(auth, sentMagicLink(sentLinks));
  const cookie = sessionCookieHeader(verified);

  const session = await callHandler(auth, "/get-session", {
    headers: { cookie },
  });
  expect(session.status).toBe(200);
  expect((await session.json()).user.email).toBe(email);

  const signOut = await callHandler(auth, "/sign-out", {
    method: "POST",
    headers: { cookie, "content-type": "application/json" },
    body: "{}",
  });
  expect(signOut.status).toBe(200);

  const revoked = await callHandler(auth, "/get-session", {
    headers: { cookie },
  });
  expect(await revoked.json()).toBeNull();
});

describe.skipIf(!testDatabase)(
  "Better Auth handler on the migrated disposable Postgres",
  () => {
    test("rejects magic-link profile fields before creating verification or sending email", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks });
      const email = uniqueEmail("profile-fields");
      const rawProfileSecret = `profile-secret-${crypto.randomUUID()}`;

      workspaceLogs.reset();
      const response = await callHandler(auth, "/sign-in/magic-link", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          email,
          name: rawProfileSecret,
          image: rawProfileSecret,
        }),
      });

      expect(response.status).toBe(400);
      expect(await response.text()).not.toContain(rawProfileSecret);
      expect(sentLinks).toHaveLength(0);
      expect(workspaceLogs.records()).toHaveLength(0);

      const verification = await database().pool.query(
        `select id from auth.verification where value like $1`,
        [`%${email}%`]
      );
      expect(verification.rows).toHaveLength(0);

      const user = await database().pool.query(
        `select id from auth."user" where email = $1`,
        [email]
      );
      expect(user.rows).toHaveLength(0);
    });

    const localeOf = async (accountId: string) =>
      (
        await database().pool.query<{ locale: string | null }>(
          `select locale from auth."user" where id = $1`,
          [accountId]
        )
      ).rows[0]?.locale;

    const readCreatedUser = async (id: string) => {
      const { rows } = await database().pool.query<{
        id: string;
        locale: string | null;
        email_verified: boolean;
        customer_account_id: string | null;
      }>(
        `select auth_user.id, auth_user.locale, auth_user.email_verified,
                customer_accounts.id as customer_account_id
         from auth."user" as auth_user
         left join customer_accounts on customer_accounts.id = auth_user.id
         where auth_user.id = $1`,
        [id]
      );
      return rows[0];
    };

    test("sets the locale preference from the initiating site locale in the account-creation insert", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks });

      const createdLocaleFor = async (email: string) => {
        const userId = await userIdForEmail(email);
        expect(userId).toBeTruthy();
        return localeOf(requireValue(userId, "auth user ID"));
      };

      const emailEn = uniqueEmail("seed-en");
      await signInForMagicLink(auth, emailEn, "/en-US/account");
      await verifyMagicLink(auth, sentMagicLink(sentLinks));
      expect(await createdLocaleFor(emailEn)).toBe("en-US");

      const emailCs = uniqueEmail("seed-cs");
      await signInForMagicLink(auth, emailCs, "/cs-CZ/account");
      await verifyMagicLink(auth, sentMagicLink(sentLinks, 1));
      expect(await createdLocaleFor(emailCs)).toBe("cs-CZ");

      const emailDefault = uniqueEmail("seed-default");
      await signInForMagicLink(auth, emailDefault);
      await verifyMagicLink(auth, sentMagicLink(sentLinks, 2));
      expect(await createdLocaleFor(emailDefault)).toBe("en-US");
    });

    test("creates the durable account for a magic-link sign-up", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks });
      const email = uniqueEmail("account-sign-up");

      await signInForMagicLink(auth, email);
      const verified = await verifyMagicLink(auth, sentMagicLink(sentLinks));
      expect(getSessionCookie(verified)).toBeTruthy();

      const userId = requireValue(await userIdForEmail(email), "auth user ID");
      const { rows } = await database().pool.query<{
        user_id: string;
        customer_account_id: string | null;
      }>(
        `select auth_user.id as user_id, customer_accounts.id as customer_account_id
         from auth."user" as auth_user
         left join customer_accounts on customer_accounts.id = auth_user.id
         where auth_user.id = $1`,
        [userId]
      );

      expect(rows).toEqual([
        {
          user_id: userId,
          customer_account_id: userId,
        },
      ]);
    });

    test("creates a durable account for internal user creation with a supplied locale", async () => {
      const auth = makeTestAuth();
      const context = await auth.$context;
      const id = context.generateId({ model: "user" });
      if (id === false) throw new Error("Expected a generated auth user ID");
      const { internalAdapter } = context;
      const user = await internalAdapter.createUser(
        {
          id,
          email: uniqueEmail("internal-account-locale"),
          name: "",
          emailVerified: false,
          locale: "cs-CZ",
        },
        { method: "internal" }
      );

      expect(user.id).toBe(id);
      expect(await readCreatedUser(id)).toEqual({
        id,
        locale: "cs-CZ",
        email_verified: false,
        customer_account_id: id,
      });
    });

    test("uses the default locale for internal user creation without one", async () => {
      const auth = makeTestAuth();
      const context = await auth.$context;
      const id = context.generateId({ model: "user" });
      if (id === false) throw new Error("Expected a generated auth user ID");
      const { internalAdapter } = context;
      const user = await internalAdapter.createUser(
        {
          id,
          email: uniqueEmail("internal-account-default-locale"),
          name: "",
          emailVerified: false,
        },
        { method: "internal" }
      );

      expect(user.id).toBe(id);
      expect(await readCreatedUser(id)).toEqual({
        id,
        locale: "en-US",
        email_verified: false,
        customer_account_id: id,
      });
    });

    test("rejects internal user creation without an id and creates no rows", async () => {
      const auth = makeTestAuth();
      const { internalAdapter } = await auth.$context;
      const email = uniqueEmail("internal-account-missing-id");
      const before = await database().pool.query<{ count: string }>(
        `select count(*)::text as count from customer_accounts`
      );

      await expect(
        internalAdapter.createUser(
          {
            email,
            name: "",
            emailVerified: false,
          },
          { method: "internal" }
        )
      ).rejects.toThrow(/valid account identifier/);

      const users = await database().pool.query(
        `select id from auth."user" where email = $1`,
        [email]
      );
      const after = await database().pool.query<{ count: string }>(
        `select count(*)::text as count from customer_accounts`
      );

      expect(users.rows).toHaveLength(0);
      expect(after.rows[0]?.count).toBe(before.rows[0]?.count);
    });

    test("keeps the creation locale when a later sign-in carries another one", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks });
      const email = uniqueEmail("seed-kept");

      await signInForMagicLink(auth, email, "/cs-CZ/account");
      await verifyMagicLink(auth, sentMagicLink(sentLinks));
      await signInForMagicLink(auth, email, "/en-US/account");
      const second = await verifyMagicLink(auth, sentMagicLink(sentLinks, 1));

      expect(getSessionCookie(second)).toBeTruthy();
      expect(
        await localeOf(
          requireValue(await userIdForEmail(email), "auth user ID")
        )
      ).toBe("cs-CZ");
    });

    const insertLegacyAccount = (email: string) =>
      workspaceFixtures(database().db)
        .account("legacy", { email })
        .pipe(
          Effect.map(({ accountId }) => accountId),
          Effect.runPromise
        );

    test("signs a legacy account in and captures its first sign-in locale without overwriting it later", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks });
      const email = uniqueEmail("legacy-capture");
      const accountId = await insertLegacyAccount(email);

      await signInForMagicLink(auth, email, "/cs-CZ/account");
      const first = await verifyMagicLink(auth, sentMagicLink(sentLinks));
      expect(getSessionCookie(first)).toBeTruthy();
      expect(await localeOf(accountId)).toBe("cs-CZ");

      await signInForMagicLink(auth, email, "/en-US/account");
      const second = await verifyMagicLink(auth, sentMagicLink(sentLinks, 1));
      expect(getSessionCookie(second)).toBeTruthy();
      expect(await localeOf(accountId)).toBe("cs-CZ");
    });

    test("keeps a legacy account without a preference when the sign-in callback carries no locale", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks });
      const email = uniqueEmail("legacy-no-locale");
      const accountId = await insertLegacyAccount(email);

      await signInForMagicLink(auth, email);
      const verified = await verifyMagicLink(auth, sentMagicLink(sentLinks));

      expect(getSessionCookie(verified)).toBeTruthy();
      expect(await localeOf(accountId)).toBeNull();
    });

    test("signs a legacy account in when the preference capture fails", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({
        sentLinks,
        captureLocalePreference: () => Effect.fail(captureFailure()),
      });
      const email = uniqueEmail("legacy-capture-failure");
      const accountId = await insertLegacyAccount(email);

      workspaceLogs.reset();
      await signInForMagicLink(auth, email, "/cs-CZ/account");
      const verified = await verifyMagicLink(auth, sentMagicLink(sentLinks));

      expect(verified.status).toBe(302);
      expect(getSessionCookie(verified)).toBeTruthy();
      expect(await localeOf(accountId)).toBeNull();
      const logs = JSON.stringify(workspaceLogs.records());
      expect(logs).toContain("account-locale-preference.capture-failed");
      expect(logs).not.toContain("synthetic constraint violation");
      expect(logs).not.toContain(email);
    });

    test.each([
      ["a gift recipient's account from their first sign-in", false],
      ["an existing customer's account as before", true],
    ])("dates %s", async (_label, legacy) => {
      const provisionedAt = Temporal.Instant.from("2026-01-02T03:04:05Z");
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks });
      const email = uniqueEmail("provisioned-login");
      const { accountId } = await Effect.runPromise(
        workspaceFixtures(database().db).account("provisioned", {
          email,
          verified: false,
          legacy,
          createdAt: provisionedAt,
        })
      );
      const createdAt = async () => {
        const { rows } = await database().pool.query<{ created_at: string }>(
          "select created_at::text from customer_accounts where id = $1",
          [accountId]
        );
        return new Date(
          requireValue(rows[0], "customer account").created_at
        ).getTime();
      };

      const signInFrom = Date.now();
      await signInForMagicLink(auth, email);
      expect(await createdAt()).toBe(provisionedAt.epochMilliseconds);
      const first = await verifyMagicLink(auth, sentMagicLink(sentLinks));
      expect(getSessionCookie(first)).toBeTruthy();
      const dated = await createdAt();
      if (legacy) {
        expect(dated).toBe(provisionedAt.epochMilliseconds);
      } else {
        expect(dated).toBeGreaterThanOrEqual(signInFrom);
        expect(dated).toBeLessThanOrEqual(Date.now());
      }

      // Completing the profile records the sign-up at that instant.
      await Effect.runPromise(
        Effect.flatMap(CustomerAccountLinkRepository, (links) =>
          links.claim(
            accountId,
            DotyposCustomerIdSchema.make(uniqueDotyposCustomerId())
          )
        ).pipe(
          Effect.provide(
            CustomerAccountLinkRepository.Default.pipe(
              Layer.provide(database().layer)
            )
          )
        )
      );
      const events = await database().pool.query<{ occurred_at: string }>(
        "select occurred_at::text from customer_events where customer_account_id = $1",
        [accountId]
      );
      expect(
        events.rows.map(({ occurred_at }) => new Date(occurred_at).getTime())
      ).toEqual(legacy ? [] : [dated]);

      await signInForMagicLink(auth, email);
      await verifyMagicLink(auth, sentMagicLink(sentLinks, 1));
      expect(await createdAt()).toBe(dated);
    });

    test("signs a gift recipient in when dating the account fails", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({
        sentLinks,
        dateAccountFromLogin: () => Effect.fail(captureFailure()),
      });
      const email = uniqueEmail("provisioned-dating-failure");
      await Effect.runPromise(
        workspaceFixtures(database().db).account("provisioned", {
          email,
          verified: false,
        })
      );

      workspaceLogs.reset();
      await signInForMagicLink(auth, email);
      const verified = await verifyMagicLink(auth, sentMagicLink(sentLinks));

      expect(getSessionCookie(verified)).toBeTruthy();
      const logs = JSON.stringify(workspaceLogs.records());
      expect(logs).toContain("account.customer-account.date-failed");
      expect(logs).not.toContain(email);
    });

    test("disables public user updates and rejects direct profile writes", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks });
      const email = uniqueEmail("update-user");
      const rawProfileSecret = `update-secret-${crypto.randomUUID()}`;

      await signInForMagicLink(auth, email);
      const verified = await verifyMagicLink(auth, sentMagicLink(sentLinks));
      const cookie = sessionCookieHeader(verified);

      const publicUpdate = await callHandler(auth, "/update-user", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: JSON.stringify({
          name: rawProfileSecret,
          image: rawProfileSecret,
        }),
      });
      expect(publicUpdate.status).toBe(404);

      await expect(
        auth.api.updateUser({
          body: { name: rawProfileSecret, image: rawProfileSecret },
          headers: new Headers({
            origin: `https://${HOST}`,
            host: HOST,
            "content-type": "application/json",
            cookie,
          }),
        })
      ).rejects.toMatchObject({ status: "BAD_REQUEST", statusCode: 400 });

      const user = await database().pool.query(
        `select name, image from auth."user" where email = $1`,
        [email]
      );
      expect(user.rows).toEqual([{ name: "", image: null }]);
    });

    test("consumes a link exactly once under concurrency and rejects replay", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks });
      const email = uniqueEmail("once");

      await signInForMagicLink(auth, email, "/en-US/account");
      const link = sentMagicLink(sentLinks);

      const [first, second] = await Promise.all([
        verifyMagicLink(auth, link),
        verifyMagicLink(auth, link),
      ]);

      const withSession = [first, second].filter((r) => getSessionCookie(r));
      expect(withSession).toHaveLength(1);

      const successful = requireValue(
        withSession[0],
        "response with a session"
      );
      expect(successful.status).toBe(302);
      expect(successful.headers.get("location")).toBe(
        `https://${HOST}/en-US/account`
      );

      const userId = await userIdForEmail(email);
      expect(userId).toBeTruthy();
      const sessions = await database().pool.query(
        `select id from auth.session where user_id = $1`,
        [userId]
      );
      expect(sessions.rows).toHaveLength(1);

      const replay = await verifyMagicLink(auth, link);
      expect(getSessionCookie(replay)).toBeUndefined();
      expect(replay.headers.get("location") ?? "").toContain("error=");
    });

    test("rate limits magic-link requests per IP through the shared database", async () => {
      const authA = makeTestAuth();
      const authB = makeTestAuth();
      const ip = uniqueIp();

      for (let index = 0; index < 5; index += 1) {
        const response = await signInForMagicLink(
          index % 2 === 0 ? authA : authB,
          uniqueEmail("rate"),
          undefined,
          ip
        );
        expect(response.status).toBe(200);
      }

      const blockedOnSecondInstance = await signInForMagicLink(
        authB,
        uniqueEmail("rate"),
        undefined,
        ip
      );
      expect(blockedOnSecondInstance.status).toBe(429);
      expect(blockedOnSecondInstance.headers.get("x-retry-after")).toBeTruthy();

      const rateRows = await database().pool.query(
        `select key from auth.rate_limit where key = $1`,
        [`${ip}|/sign-in/magic-link`]
      );
      expect(rateRows.rows).toHaveLength(1);

      const otherIp = await signInForMagicLink(
        authA,
        uniqueEmail("rate"),
        undefined,
        uniqueIp()
      );
      expect(otherIp.status).toBe(200);
    });

    test("rejects disallowed origins on cookie-bearing mutations and disallowed absolute callbacks", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks });
      const email = uniqueEmail("origin");

      await signInForMagicLink(auth, email);
      const verifyResponse = await verifyMagicLink(
        auth,
        sentMagicLink(sentLinks)
      );
      const cookie = sessionCookieHeader(verifyResponse);

      workspaceLogs.reset();
      const evilOrigin = await auth.handler(
        new Request(`https://${HOST}/api/auth/sign-out`, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            origin: "https://evil.example",
            cookie,
          },
          body: "{}",
        })
      );
      expect(evilOrigin.status).toBe(403);

      const capturing = makeTestAuth({ sentLinks });
      const evilCallbackSignIn = await signInForMagicLink(
        capturing,
        uniqueEmail("callback"),
        "https://evil.example/steal"
      );
      expect(evilCallbackSignIn.status).toBe(403);

      const evilCallbackVerify = await callHandler(
        capturing,
        `/magic-link/verify?token=${sentMagicLink(sentLinks).token}&callbackURL=${encodeURIComponent("https://evil.example/steal")}`
      );
      expect(evilCallbackVerify.status).toBe(403);
      expect(workspaceLogs.records()).toHaveLength(0);
    });

    test("sets secure host-only cookies with lax same-site", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks });

      await signInForMagicLink(auth, uniqueEmail("cookie"));
      const response = await verifyMagicLink(auth, sentMagicLink(sentLinks));

      const setCookie = getSessionCookie(response);
      expect(setCookie).toBeTruthy();
      expect(setCookie).toMatch(/^__/);
      expect(setCookie).toMatch(/Secure/i);
      expect(setCookie).toMatch(/HttpOnly/i);
      expect(setCookie).toMatch(/SameSite=Lax/i);
      expect(setCookie).toMatch(/Path=\//);
      expect(setCookie).not.toMatch(/Domain=/);
    });

    test("resolves authoritative sessions and drops revoked rows immediately", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks });
      const email = uniqueEmail("authoritative");

      await signInForMagicLink(auth, email);
      const verifyResponse = await verifyMagicLink(
        auth,
        sentMagicLink(sentLinks)
      );
      const cookie = sessionCookieHeader(verifyResponse);

      const session = await callHandler(auth, "/get-session", {
        headers: { cookie },
      });
      expect(session.status).toBe(200);
      const sessionBody = decodeVerifiedSession(await session.json());
      expect(sessionBody.user.email).toBe(email);
      expect(sessionBody.user.emailVerified).toBe(true);

      await database().pool.query(
        `delete from auth.session where user_id = $1`,
        [await userIdForEmail(email)]
      );

      const revoked = await callHandler(auth, "/get-session", {
        headers: { cookie },
      });
      expect(await revoked.json()).toBeNull();
    });

    test("forces logout on every browser session when the current secret rotates", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const before = makeTestAuth({ sentLinks });
      const email = uniqueEmail("rotation");

      await signInForMagicLink(before, email);
      const verifyResponse = await verifyMagicLink(
        before,
        sentMagicLink(sentLinks)
      );
      const cookie = sessionCookieHeader(verifyResponse);

      expect(
        await (
          await callHandler(before, "/get-session", { headers: { cookie } })
        ).json()
      ).not.toBeNull();

      const after = makeTestAuth({
        secrets: [
          { version: 2, value: SECRET_V2 },
          { version: 1, value: SECRET_V1 },
        ],
      });
      const rotated = await callHandler(after, "/get-session", {
        headers: { cookie },
      });
      expect(await rotated.json()).toBeNull();
    });

    test("expires the linked Dotypos profile and cascades identity removal on fresh deletion", async () => {
      const calls: string[] = [];
      const deletionLayers = makeTestDeletionLayers((customerId) => {
        calls.push("expire");
        return expireDotyposCustomer(customerId);
      });

      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks, accountDeletion: deletionLayers });
      const email = uniqueEmail("delete");

      await signInForMagicLink(auth, email);
      const verifyResponse = await verifyMagicLink(
        auth,
        sentMagicLink(sentLinks)
      );
      const cookie = sessionCookieHeader(verifyResponse);
      const userId = requireValue(await userIdForEmail(email), "auth user ID");
      await linkAccount(userId, uniqueDotyposCustomerId());

      const deleted = await callHandler(auth, "/delete-user", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: "{}",
      });

      expect(deleted.status).toBe(200);
      expect(calls).toEqual(["expire"]);

      const user = await database().pool.query(
        `select id from auth."user" where id = $1`,
        [userId]
      );
      expect(user.rows).toHaveLength(0);

      const link = await database().pool.query(
        `select dotypos_customer_id from customer_accounts where id = $1`,
        [userId]
      );
      expect(link.rows).toEqual([{ dotypos_customer_id: null }]);

      const sessions = await database().pool.query(
        `select id from auth.session where user_id = $1`,
        [userId]
      );
      expect(sessions.rows).toHaveLength(0);
    });

    test("keeps the account, link, and durable marker when deletion fails retryably", async () => {
      const deletionLayers = makeTestDeletionLayers(() =>
        Effect.fail(
          new DotyposUncertain({
            operation: "expireCustomer",
            reason: "transport",
          })
        )
      );

      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks, accountDeletion: deletionLayers });
      const email = uniqueEmail("retry");

      await signInForMagicLink(auth, email);
      const verifyResponse = await verifyMagicLink(
        auth,
        sentMagicLink(sentLinks)
      );
      const cookie = sessionCookieHeader(verifyResponse);
      const userId = requireValue(await userIdForEmail(email), "auth user ID");
      await linkAccount(userId, uniqueDotyposCustomerId());

      const failed = await callHandler(auth, "/delete-user", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: "{}",
      });
      expect(failed.status).toBe(500);

      const user = await database().pool.query(
        `select deletion_requested_at from auth."user" where id = $1`,
        [userId]
      );
      expect(user.rows).toHaveLength(1);
      expect(
        requireValue(user.rows[0], "auth user row").deletion_requested_at
      ).not.toBeNull();

      const link = await database().pool.query(
        `select dotypos_customer_id from customer_accounts where id = $1`,
        [userId]
      );
      expect(link.rows).toHaveLength(1);
      expect(link.rows[0]?.dotypos_customer_id).not.toBeNull();
    });

    test("refuses a direct deletion request from a review account and keeps its login", async () => {
      const calls: string[] = [];
      const deletionLayers = makeTestDeletionLayers(
        (customerId) => {
          calls.push("expire");
          return expireDotyposCustomer(customerId);
        },
        () => {
          calls.push("destroy-avatar");
          return Effect.void;
        }
      );

      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks, accountDeletion: deletionLayers });
      const email = uniqueEmail("delete-review");

      await signInForMagicLink(auth, email);
      const verifyResponse = await verifyMagicLink(
        auth,
        sentMagicLink(sentLinks)
      );
      const cookie = sessionCookieHeader(verifyResponse);
      const userId = requireValue(await userIdForEmail(email), "auth user ID");
      await database().pool.query(
        `update customer_accounts set review = true where id = $1`,
        [userId]
      );

      const refused = await callHandler(auth, "/delete-user", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: "{}",
      });
      expect(refused.status).toBe(403);
      expect(await refused.json()).toMatchObject({
        code: "REVIEW_ACCOUNT_DELETION_REFUSED",
      });
      expect(calls).toEqual([]);

      const user = await database().pool.query(
        `select deletion_requested_at from auth."user" where id = $1`,
        [userId]
      );
      expect(user.rows).toEqual([{ deletion_requested_at: null }]);

      const account = await database().pool.query(
        `select deleted_at from customer_accounts where id = $1`,
        [userId]
      );
      expect(account.rows).toEqual([{ deleted_at: null }]);

      const sessions = await database().pool.query(
        `select id from auth.session where user_id = $1`,
        [userId]
      );
      expect(sessions.rows).toHaveLength(1);
    });

    test("keeps the auth identity and link when avatar deletion has an unknown provider outcome", async () => {
      const deletionLayers = makeTestDeletionLayers(expireDotyposCustomer, () =>
        Effect.fail(new CustomerAvatarProviderError({}))
      );

      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks, accountDeletion: deletionLayers });
      const email = uniqueEmail("avatar-delete-retry");

      await signInForMagicLink(auth, email);
      const verifyResponse = await verifyMagicLink(
        auth,
        sentMagicLink(sentLinks)
      );
      const cookie = sessionCookieHeader(verifyResponse);
      const userId = requireValue(await userIdForEmail(email), "auth user ID");
      await linkAccount(userId, uniqueDotyposCustomerId());

      const failed = await callHandler(auth, "/delete-user", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: "{}",
      });
      expect(failed.status).toBe(500);

      const user = await database().pool.query(
        `select deletion_requested_at from auth."user" where id = $1`,
        [userId]
      );
      expect(user.rows).toHaveLength(1);
      expect(
        requireValue(user.rows[0], "auth user row").deletion_requested_at
      ).not.toBeNull();

      const link = await database().pool.query(
        `select dotypos_customer_id from customer_accounts where id = $1`,
        [userId]
      );
      expect(link.rows).toHaveLength(1);
      expect(link.rows[0]?.dotypos_customer_id).not.toBeNull();
    });

    test("rejects stale sessions before the deletion hook runs", async () => {
      let hookCalls = 0;
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({
        sentLinks,
        accountDeletion: testAccountDeletion(() =>
          Effect.sync(() => {
            hookCalls += 1;
          })
        ),
      });
      const email = uniqueEmail("stale");

      await signInForMagicLink(auth, email);
      const verifyResponse = await verifyMagicLink(
        auth,
        sentMagicLink(sentLinks)
      );
      const cookie = sessionCookieHeader(verifyResponse);
      const userId = requireValue(await userIdForEmail(email), "auth user ID");

      await database().pool.query(
        `update auth.session set created_at = now() - interval '20 minutes' where user_id = $1`,
        [userId]
      );

      const stale = await callHandler(auth, "/delete-user", {
        method: "POST",
        headers: { cookie, "content-type": "application/json" },
        body: "{}",
      });

      expect(stale.status).toBe(400);
      expect(hookCalls).toBe(0);

      const user = await database().pool.query(
        `select id from auth."user" where id = $1`,
        [userId]
      );
      expect(user.rows).toHaveLength(1);
    });

    test("serializes deletion behind the account advisory lock", async () => {
      const deletionLayers = makeTestDeletionLayers(expireDotyposCustomer);

      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({ sentLinks, accountDeletion: deletionLayers });
      const email = uniqueEmail("locked");

      await signInForMagicLink(auth, email);
      const verifyResponse = await verifyMagicLink(
        auth,
        sentMagicLink(sentLinks)
      );
      const cookie = sessionCookieHeader(verifyResponse);
      const userId = requireValue(await userIdForEmail(email), "auth user ID");
      await linkAccount(userId, uniqueDotyposCustomerId());

      const lockKey: [string, string] = ["customer-account", userId];

      await Effect.runPromise(
        Effect.gen(function* () {
          const lockHeld = yield* Deferred.make<void>();
          const lockReleased = yield* Deferred.make<void>();

          const holdFiber = yield* Effect.forkChild(
            withPostgresAdvisoryLocks(
              Context.get(
                database().databasePool.postgres,
                SqlClient.SqlClient
              ),
              [lockKey],
              Deferred.succeed(lockHeld, undefined).pipe(
                Effect.andThen(Deferred.await(lockReleased)),
                Effect.orDie
              )
            ).pipe(Effect.orDie)
          );
          yield* Deferred.await(lockHeld);

          const deletion = callHandler(auth, "/delete-user", {
            method: "POST",
            headers: { cookie, "content-type": "application/json" },
            body: "{}",
          }).then((response) => response.status);

          yield* Effect.promise(() =>
            waitForAccountAdvisoryLockWait(database().pool, userId)
          );

          const stillThere = yield* Effect.promise(() =>
            database().pool.query(`select id from auth."user" where id = $1`, [
              userId,
            ])
          );
          expect(stillThere.rows).toHaveLength(1);

          yield* Deferred.succeed(lockReleased, undefined);
          expect(yield* Effect.promise(() => deletion)).toBe(200);

          yield* Fiber.join(holdFiber);
        })
      );

      const user = await database().pool.query(
        `select id from auth."user" where id = $1`,
        [userId]
      );
      expect(user.rows).toHaveLength(0);
    });
  }
);
