import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { EMAIL_TEST_DOMAIN } from "@deskohub/test-email";
import type { CustomerAccountId } from "@deskohub/workspace-domain/features/account/customer-account";
import { memoryAdapter } from "better-auth/adapters/memory";
import { Effect, Redacted, Schema } from "effect";
import { BotDetectedError } from "@/shared/backend/bot-protection/bot-protection.service";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { requireTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  type CapturedMagicLink,
  callHandler,
  cookieJar,
  getSessionCookie,
  HOST,
  makeMemoryAuthStore,
  makeTestAuth,
  sentMagicLink,
  signInForMagicLink,
  type TestAuth,
  type TestAuthOptions,
  testDatabase,
  uniqueEmail,
  uniqueIp,
  verifyMagicLink,
} from "./auth-handler.test-utils";
import { errorCode } from "./auth-response.test-utils";

const ORIGIN = `https://${HOST}`;
const googleSignIn = {
  clientId: "synthetic-client.apps.googleusercontent.com",
  clientSecret: Redacted.make("synthetic-google-client-secret"),
};

type MemoryStore = ReturnType<typeof makeMemoryAuthStore>;

const makeGoogleAuth = (
  options: Omit<TestAuthOptions, "database"> & {
    readonly store?: MemoryStore;
  } = {}
) => {
  const { store = makeMemoryAuthStore(), ...rest } = options;
  return {
    auth: makeTestAuth({
      googleSignIn,
      ...rest,
      database: memoryAdapter(store),
    }),
    store,
  };
};

/** A `/sign-in/social` body, including the fields the guard refuses. */
type SocialSignInBody = {
  readonly provider?: string;
  readonly callbackURL?: string;
  readonly errorCallbackURL?: string;
  readonly newUserCallbackURL?: string;
  readonly scopes?: readonly string[];
  readonly idToken?: { readonly token: string };
};

const startGoogleSignIn = (
  auth: TestAuth,
  body: SocialSignInBody,
  ip = uniqueIp()
) =>
  callHandler(auth, "/sign-in/social", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vercel-forwarded-for": ip,
    },
    body: JSON.stringify(body),
  });

/** The ID token claims Better Auth reads from Google's token response. */
type GoogleIdTokenClaims = {
  readonly iss: string;
  readonly aud: string;
  readonly sub: string;
  readonly email: string;
  readonly email_verified: boolean;
  readonly name: string;
  readonly picture: string;
  readonly locale: string;
  readonly iat: number;
  readonly exp: number;
  readonly hd: string | undefined;
};

const base64url = (
  value: { readonly alg: string; readonly kid: string } | GoogleIdTokenClaims
) => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * The ID token Google's token endpoint returns. Better Auth reads the claims
 * of a token it received from Google over TLS without verifying the
 * signature, so a synthetic one carries no key.
 */
const googleIdToken = (claims: {
  readonly sub: string;
  readonly email: string;
  readonly emailVerified: boolean;
  readonly hostedDomain?: string | undefined;
}) => {
  const now = Math.floor(Date.now() / 1000);
  return [
    base64url({ alg: "RS256", kid: "synthetic" }),
    base64url({
      iss: "https://accounts.google.com",
      aud: googleSignIn.clientId,
      sub: claims.sub,
      email: claims.email,
      email_verified: claims.emailVerified,
      name: "Synthetic Google Name",
      picture: "https://lh3.googleusercontent.invalid/synthetic",
      locale: "en",
      iat: now,
      exp: now + 300,
      // JSON leaves an absent hosted domain out of the claims.
      hd: claims.hostedDomain,
    }),
    "synthetic-signature",
  ].join(".");
};

const googleRequests: string[] = [];
afterEach(() => {
  googleRequests.length = 0;
});

/**
 * Runs the redirect flow to its callback: starts the sign-in, lets Google
 * "return" the identity, and answers the callback request.
 */
const completeGoogleSignIn = async (
  auth: TestAuth,
  identity: {
    readonly email: string;
    readonly emailVerified?: boolean;
    readonly hostedDomain?: string;
    readonly sub?: string;
  },
  callbackURL = "/cs-CZ/account",
  errorCallbackURL = "/cs-CZ/sign-in"
) => {
  const ip = uniqueIp();
  const start = await startGoogleSignIn(
    auth,
    { provider: "google", callbackURL, errorCallbackURL },
    ip
  );
  expect(start.status).toBe(200);
  const authorization = new URL(
    requireValue(start.headers.get("location"), "Google authorization URL")
  );
  const state = requireValue(
    authorization.searchParams.get("state"),
    "OAuth state"
  );
  const idToken = googleIdToken({
    sub: identity.sub ?? crypto.randomUUID(),
    email: identity.email,
    emailVerified: identity.emailVerified ?? true,
    hostedDomain: identity.hostedDomain,
  });
  const fetchGoogle = spyOn(globalThis, "fetch").mockImplementation(
    Object.assign(
      (request: string | Request | URL) => {
        const url = request instanceof Request ? request.url : String(request);
        googleRequests.push(url);
        return url === "https://oauth2.googleapis.com/token"
          ? Promise.resolve(
              Response.json({
                id_token: idToken,
                access_token: "synthetic-google-access-token",
                refresh_token: "synthetic-google-refresh-token",
                expires_in: 3600,
                scope: "openid email profile",
                token_type: "Bearer",
              })
            )
          : Promise.reject(new Error(`Unexpected request to ${url}`));
      },
      { preconnect: globalThis.fetch.preconnect }
    )
  );
  const callback = new URL(`${ORIGIN}/api/auth/callback/google`);
  callback.searchParams.set("code", "synthetic-code");
  callback.searchParams.set("state", state);
  try {
    return await callHandler(
      auth,
      `${callback.pathname.slice("/api/auth".length)}${callback.search}`,
      {
        headers: {
          cookie: start.headers
            .getSetCookie()
            .map((entry) => cookieJar(entry))
            .join("; "),
          "x-vercel-forwarded-for": ip,
        },
      }
    );
  } finally {
    fetchGoogle.mockRestore();
  }
};

const redirectOf = (response: Response) =>
  new URL(requireValue(response.headers.get("location"), "redirect"), ORIGIN);

const workspaceAddress = (label: string) => uniqueEmail(label);

const decodeStatus = Schema.decodeUnknownSync(
  Schema.Struct({ enabled: Schema.Boolean })
);

describe("Google sign-in status", () => {
  test("answers whether Google sign-in is configured, without caching", async () => {
    const enabled = makeGoogleAuth().auth;
    const disabled = makeTestAuth({
      database: memoryAdapter(makeMemoryAuthStore()),
    });

    for (const [auth, expected] of [
      [enabled, true],
      [disabled, false],
    ] as const) {
      const response = await callHandler(auth, "/google/status");
      expect(response.status).toBe(200);
      expect(decodeStatus(await response.json())).toEqual({
        enabled: expected,
      });
      expect(response.headers.get("cache-control")).toContain("no-store");
    }
  });
});

describe("Google sign-in start", () => {
  test("redirects to Google with this deployment's callback and no extra scopes", async () => {
    const { auth, store } = makeGoogleAuth();

    const response = await startGoogleSignIn(auth, {
      provider: "google",
      callbackURL: "/en-US/account",
      errorCallbackURL: `${ORIGIN}/en-US/sign-in`,
    });

    expect(response.status).toBe(200);
    const authorization = redirectOf(response);
    expect(authorization.origin).toBe("https://accounts.google.com");
    expect(authorization.searchParams.get("redirect_uri")).toBe(
      `${ORIGIN}/api/auth/callback/google`
    );
    expect(authorization.searchParams.get("client_id")).toBe(
      googleSignIn.clientId
    );
    expect(authorization.searchParams.get("prompt")).toBe("select_account");
    expect(authorization.searchParams.get("scope")?.split(" ").sort()).toEqual([
      "email",
      "openid",
      "profile",
    ]);
    expect(authorization.searchParams.get("code_challenge_method")).toBe(
      "S256"
    );
    expect(authorization.toString()).not.toContain(
      Redacted.value(googleSignIn.clientSecret)
    );
    // The OAuth state waits in the verification table.
    expect(store.verification).toHaveLength(1);
  });

  test("answers the provider as missing while Google sign-in is off", async () => {
    const store = makeMemoryAuthStore();
    const auth = makeTestAuth({ database: memoryAdapter(store) });

    const response = await startGoogleSignIn(auth, {
      provider: "google",
      callbackURL: "/en-US/account",
    });

    expect(response.status).toBe(404);
    expect(await errorCode(response)).toBe("PROVIDER_NOT_FOUND");
    expect(store.verification).toHaveLength(0);
  });

  test.each([
    [
      "another origin's callback",
      { callbackURL: "https://attacker.invalid/account" },
      403,
      "INVALID_CALLBACK_URL",
    ],
    [
      "a protocol-relative callback",
      { callbackURL: "//attacker.invalid/account" },
      403,
      "INVALID_CALLBACK_URL",
    ],
    [
      "a backslash callback",
      { callbackURL: "/\\attacker.invalid/account" },
      403,
      "INVALID_CALLBACK_URL",
    ],
    [
      "the app scheme as callback",
      { callbackURL: "deskohub://auth/callback" },
      403,
      "INVALID_CALLBACK_URL",
    ],
    [
      "another origin's error callback",
      {
        callbackURL: "/en-US/account",
        errorCallbackURL: "https://attacker.invalid/error",
      },
      403,
      "INVALID_ERROR_CALLBACK_URL",
    ],
    ["no callback", {}, 400, "INVALID_SIGN_IN_REQUEST"],
    [
      "extra scopes",
      { callbackURL: "/en-US/account", scopes: ["https://mail.google.com/"] },
      400,
      "INVALID_SIGN_IN_REQUEST",
    ],
    [
      "a new-user callback",
      { callbackURL: "/en-US/account", newUserCallbackURL: "/en-US/welcome" },
      400,
      "INVALID_SIGN_IN_REQUEST",
    ],
    [
      "a client-held ID token",
      { callbackURL: "/en-US/account", idToken: { token: "synthetic" } },
      400,
      "GOOGLE_REDIRECT_REQUIRED",
    ],
    [
      "another provider",
      { provider: "github", callbackURL: "/en-US/account" },
      404,
      "PROVIDER_NOT_FOUND",
    ],
  ] as const)(
    "refuses %s before storing any state",
    async (_label, body, status, code) => {
      const { auth, store } = makeGoogleAuth();

      const response = await startGoogleSignIn(auth, {
        provider: "google",
        ...body,
      });

      expect(response.status).toBe(status);
      expect(await errorCode(response)).toBe(code);
      expect(response.headers.get("location")).toBeNull();
      expect(store.verification).toHaveLength(0);
    }
  );

  test("allows ten starts per client address per ten minutes", async () => {
    const { auth } = makeGoogleAuth();
    const ip = uniqueIp();
    const start = () =>
      startGoogleSignIn(
        auth,
        { provider: "google", callbackURL: "/en-US/account" },
        ip
      );

    for (let attempt = 0; attempt < 10; attempt += 1) {
      expect((await start()).status).toBe(200);
    }
    expect((await start()).status).toBe(429);
  });

  test("refuses an automated request through BotID", async () => {
    const { auth, store } = makeGoogleAuth({
      verifyHuman: () =>
        Effect.fail(
          new BotDetectedError({
            message: "Synthetic bot.",
            reason: "unverified_bot",
          })
        ),
    });

    const response = await startGoogleSignIn(auth, {
      provider: "google",
      callbackURL: "/en-US/account",
    });

    expect(response.status).toBe(403);
    expect(await errorCode(response)).toBe("BOT_DETECTED");
    expect(store.verification).toHaveLength(0);
  });
});

describe("Google sign-in callback", () => {
  test("creates a login for an authoritative address and keeps no Google data beyond its subject", async () => {
    const accounts: CustomerAccountId[] = [];
    const gifts: CustomerAccountId[] = [];
    const { auth, store } = makeGoogleAuth({
      createCustomerAccount: (accountId) =>
        Effect.sync(() => {
          accounts.push(accountId);
        }),
      recordEntryPackGiftSignIn: (accountId) =>
        Effect.sync(() => {
          gifts.push(accountId);
        }),
    });
    const email = workspaceAddress("google-new");

    const response = await completeGoogleSignIn(auth, {
      email,
      hostedDomain: EMAIL_TEST_DOMAIN,
      sub: "synthetic-google-subject",
    });

    expect(response.status).toBe(302);
    expect(redirectOf(response).toString()).toBe(`${ORIGIN}/cs-CZ/account`);
    expect(getSessionCookie(response)).toBeDefined();
    expect(googleRequests).toEqual(["https://oauth2.googleapis.com/token"]);
    const user = requireValue(store.user[0], "created login");
    expect(store.user).toHaveLength(1);
    expect(user).toMatchObject({
      email,
      emailVerified: true,
      name: "",
      locale: "cs-CZ",
    });
    expect(user.image ?? null).toBeNull();
    expect(accounts.map(String)).toEqual([user.id]);
    expect(gifts.map(String)).toEqual([user.id]);
    expect(store.account).toHaveLength(1);
    expect(store.account[0]).toMatchObject({
      providerId: "google",
      accountId: "synthetic-google-subject",
      userId: user.id,
      accessToken: null,
      refreshToken: null,
      idToken: null,
      accessTokenExpiresAt: null,
      refreshTokenExpiresAt: null,
      scope: null,
    });
    const session = requireValue(store.session[0], "session");
    expect(session).toMatchObject({
      userId: user.id,
      ipAddress: null,
      userAgent: null,
      signedInWithCredential: true,
    });
  });

  test("signs a linked Google account in again without storing tokens", async () => {
    const { auth, store } = makeGoogleAuth();
    const email = workspaceAddress("google-returning");
    const identity = {
      email,
      hostedDomain: EMAIL_TEST_DOMAIN,
      sub: crypto.randomUUID(),
    };

    expect((await completeGoogleSignIn(auth, identity)).status).toBe(302);
    const returning = await completeGoogleSignIn(auth, identity);

    expect(getSessionCookie(returning)).toBeDefined();
    expect(store.user).toHaveLength(1);
    expect(store.account).toHaveLength(1);
    expect(store.account[0]?.accessToken ?? null).toBeNull();
    expect(store.account[0]?.idToken ?? null).toBeNull();
    expect(store.session).toHaveLength(2);
  });

  test("links an authoritative Google account to the existing login of its address", async () => {
    const links: CapturedMagicLink[] = [];
    const { auth, store } = makeGoogleAuth({ sentLinks: links });
    const email = workspaceAddress("google-link");
    await signInForMagicLink(auth, email, "/en-US/account");
    await verifyMagicLink(auth, sentMagicLink(links));
    const existing = requireValue(store.user[0], "magic-link login");

    const response = await completeGoogleSignIn(auth, {
      email,
      hostedDomain: EMAIL_TEST_DOMAIN,
    });

    expect(getSessionCookie(response)).toBeDefined();
    expect(store.user).toHaveLength(1);
    expect(store.account).toEqual([
      expect.objectContaining({ providerId: "google", userId: existing.id }),
    ]);
  });

  test.each([
    [
      "an address Google reports unverified",
      { emailVerified: false, hostedDomain: EMAIL_TEST_DOMAIN },
      "google_email_not_verified",
    ],
    [
      "an address outside Google's domains",
      {},
      "google_email_not_authoritative",
    ],
    [
      "a Workspace account on another hosted domain",
      { hostedDomain: "another-domain.invalid" },
      "google_email_not_authoritative",
    ],
  ] as const)("refuses a new login for %s", async (_label, identity, error) => {
    const { auth, store } = makeGoogleAuth();

    const response = await completeGoogleSignIn(auth, {
      email: workspaceAddress("google-refused"),
      ...identity,
    });

    const redirect = redirectOf(response);
    expect(redirect.pathname).toBe("/cs-CZ/sign-in");
    expect(redirect.searchParams.get("error")).toBe(error);
    expect(getSessionCookie(response)).toBeUndefined();
    expect(store.user).toHaveLength(0);
    expect(store.account).toHaveLength(0);
    expect(store.session).toHaveLength(0);
  });

  test("refuses to link a non-authoritative Google account to an existing login", async () => {
    const links: CapturedMagicLink[] = [];
    const { auth, store } = makeGoogleAuth({ sentLinks: links });
    const email = workspaceAddress("google-takeover");
    await signInForMagicLink(auth, email, "/en-US/account");
    await verifyMagicLink(auth, sentMagicLink(links));
    const sessions = store.session.length;

    const response = await completeGoogleSignIn(auth, { email });

    expect(redirectOf(response).searchParams.get("error")).toBe(
      "google_email_not_authoritative"
    );
    expect(store.account).toHaveLength(0);
    expect(store.session).toHaveLength(sessions);
  });

  test("never signs a review login in with Google", async () => {
    const reviewLogin = {
      email: workspaceAddress("google-review"),
      password: `review-${crypto.randomUUID()}`,
    };
    const { auth, store } = makeGoogleAuth({
      reviewAccountCredentials: [reviewLogin],
    });

    const allowlisted = await completeGoogleSignIn(auth, {
      email: reviewLogin.email,
      hostedDomain: EMAIL_TEST_DOMAIN,
    });

    expect(redirectOf(allowlisted).searchParams.get("error")).toBe(
      "google_review_account"
    );
    expect(store.user).toHaveLength(0);
  });

  test("keeps review logins' password sign-in working while Google is on", async () => {
    const reviewLogin = {
      email: workspaceAddress("google-on-review-password"),
      password: `review-${crypto.randomUUID()}`,
    };
    const { auth, store } = makeGoogleAuth({
      reviewAccountCredentials: [reviewLogin],
    });

    const response = await callHandler(auth, "/sign-in/email", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-vercel-forwarded-for": uniqueIp(),
      },
      body: JSON.stringify({ ...reviewLogin, callbackURL: "/en-US/account" }),
    });

    expect(response.status).toBe(200);
    expect(getSessionCookie(response)).toBeDefined();
    expect(store.user).toHaveLength(1);
  });

  test("never links Google to a marked review account", async () => {
    const links: CapturedMagicLink[] = [];
    const marked = new Set<string>();
    const { auth, store } = makeGoogleAuth({
      sentLinks: links,
      isReviewAccount: (accountId) => Effect.sync(() => marked.has(accountId)),
    });
    const email = workspaceAddress("google-marked-review");
    await signInForMagicLink(auth, email, "/en-US/account");
    await verifyMagicLink(auth, sentMagicLink(links));
    marked.add(requireValue(store.user[0], "login").id);

    const response = await completeGoogleSignIn(auth, {
      email,
      hostedDomain: EMAIL_TEST_DOMAIN,
    });

    expect(redirectOf(response).searchParams.get("error")).toBe(
      "google_review_account"
    );
    expect(store.account).toHaveLength(0);
  });
});

describe.skipIf(!testDatabase)(
  "Google sign-in on the migrated disposable Postgres",
  () => {
    test("stores the login, its durable account, and a token-free Google account", async () => {
      const auth = makeTestAuth({ googleSignIn });
      const email = workspaceAddress("google-postgres");
      const subject = `synthetic-subject-${crypto.randomUUID()}`;

      const response = await completeGoogleSignIn(auth, {
        email,
        hostedDomain: EMAIL_TEST_DOMAIN,
        sub: subject,
      });

      expect(getSessionCookie(response)).toBeDefined();
      const { pool } = requireTestDatabase(testDatabase);
      const { rows } = await pool.query<{
        readonly user_id: string;
        readonly locale: string | null;
        readonly name: string;
        readonly image: string | null;
        readonly provider_id: string;
        readonly access_token: string | null;
        readonly refresh_token: string | null;
        readonly id_token: string | null;
        readonly scope: string | null;
        readonly durable_account: string | null;
      }>(
        `select u.id as user_id, u.locale, u.name, u.image, a.provider_id,
              a.access_token, a.refresh_token, a.id_token, a.scope,
              c.id as durable_account
         from auth."user" u
         join auth.account a on a.user_id = u.id
         left join customer_accounts c on c.id = u.id
        where a.account_id = $1`,
        [subject]
      );
      expect(rows).toEqual([
        {
          user_id: expect.any(String),
          locale: "cs-CZ",
          name: "",
          image: null,
          provider_id: "google",
          access_token: null,
          refresh_token: null,
          id_token: null,
          scope: null,
          durable_account: rows[0]?.user_id ?? null,
        },
      ]);
    });
  }
);

describe("Google account endpoints", () => {
  test.each([
    ["POST", "/link-social"],
    ["GET", "/get-access-token"],
    ["POST", "/get-access-token"],
    ["POST", "/refresh-token"],
    ["GET", "/account-info"],
  ] as const)("keeps %s %s unreachable", async (method, path) => {
    const { auth } = makeGoogleAuth();
    const email = workspaceAddress("google-endpoints");
    const signedIn = await completeGoogleSignIn(auth, {
      email,
      hostedDomain: EMAIL_TEST_DOMAIN,
    });
    const cookie = cookieJar(
      requireValue(getSessionCookie(signedIn), "session cookie")
    );

    const response = await callHandler(auth, path, {
      method,
      headers: { cookie, "content-type": "application/json" },
      body:
        method === "POST"
          ? JSON.stringify({
              provider: "google",
              providerId: "google",
              callbackURL: "/en-US/account",
            })
          : null,
    });

    expect(response.status).toBe(404);
  });
});
