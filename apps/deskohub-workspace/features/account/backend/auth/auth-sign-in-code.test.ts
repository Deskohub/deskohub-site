import { describe, expect, test } from "bun:test";
import {
  digestVerificationKey,
  signInEmailLimit,
} from "@deskohub/workspace-backend/features/account/auth/auth-options";
import { renderMagicLinkEmail } from "@deskohub/workspace-backend/features/account/auth/magic-link-email";
import { Effect, Schema } from "effect";
import {
  BotDetectedError,
  type VerifyHumanInput,
} from "@/shared/backend/bot-protection/bot-protection.service";
import { customerAgentNames } from "@/shared/bot-protection/customer-agents";
import { requireValue } from "@/shared/testing/require-value.test-utils";
import { requireTestDatabase } from "@/shared/testing/workspace-postgres-test-database.test-utils";
import {
  buildDatabaseAdapter,
  type CapturedMagicLink,
  callHandler,
  callNativeHandler,
  getSessionCookie,
  makeMemoryTestAuth,
  makeTestAuth,
  realCreateCustomerAccount,
  sentMagicLink,
  sessionCookieHeader,
  type TestAuth,
  testAccountDeletion,
  testDatabase,
  unavailableFlag,
  unbuildableFlagProvider,
  uniqueEmail,
  uniqueIp,
  userIdForEmail,
  verifyMagicLink,
} from "./auth-handler.test-utils";

const database = () => requireTestDatabase(testDatabase);

/** Every field these tests send, including the ones the guard rejects. */
type AuthRequestBody = {
  readonly email?: string;
  readonly otp?: string;
  readonly type?: string;
  readonly callbackURL?: string;
  readonly metadata?: {
    readonly locale?: string;
    readonly signInCode?: boolean;
    readonly nextSignInEmailAt?: string;
  };
  readonly name?: string;
  readonly image?: string;
  readonly locale?: string;
  readonly deletionRequestedAt?: string;
  readonly emailVerified?: boolean;
};

const postJson = (
  auth: TestAuth,
  path: string,
  body: AuthRequestBody,
  headers: Readonly<Record<string, string>> = {}
) =>
  callHandler(auth, path, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-vercel-forwarded-for": uniqueIp(),
      ...headers,
    },
    body: JSON.stringify(body),
  });

const sendSignInEmail = (
  auth: TestAuth,
  email: string,
  body: AuthRequestBody = {}
) =>
  postJson(auth, "/sign-in/magic-link", {
    email,
    callbackURL: "/en-US/auth/callback",
    ...body,
  });

const signInWithCode = (
  auth: TestAuth,
  email: string,
  otp: string,
  callbackURL = "/en-US/auth/callback"
) => postJson(auth, "/sign-in/email-otp", { email, otp, callbackURL });

const wrongCode = (code: string) => (code === "000000" ? "111111" : "000000");

const requireSignInCode = (link: CapturedMagicLink | undefined) =>
  requireValue(requireValue(link, "sent magic link").code, "sent sign-in code");

describe("verified sign-in gift recording", () => {
  test.each(["link", "code"] as const)(
    "records the durable account and new session time once after %s sign-in",
    async (method) => {
      const sentLinks: CapturedMagicLink[] = [];
      const signIns: { accountId: string; at: Temporal.Instant }[] = [];
      const { auth, store } = makeMemoryTestAuth({
        sentLinks,
        signInCodeFlag: Effect.succeed(true),
        recordEntryPackGiftSignIn: (accountId, at) =>
          Effect.sync(() => {
            signIns.push({ accountId, at });
          }),
      });
      const email = uniqueEmail("gift-holder");
      expect((await sendSignInEmail(auth, email)).status).toBe(200);
      expect(signIns).toEqual([]);

      const link = sentMagicLink(sentLinks);
      const verify = () =>
        method === "link"
          ? verifyMagicLink(auth, link)
          : signInWithCode(auth, email, requireSignInCode(link));
      const verified = await verify();
      expect(getSessionCookie(verified)).toBeDefined();
      const session = requireValue(store.session[0], "stored session");
      expect(signIns).toEqual([
        {
          accountId: session.userId,
          at: Temporal.Instant.fromEpochMilliseconds(
            session.createdAt.getTime()
          ),
        },
      ]);

      expect(getSessionCookie(await verify())).toBeUndefined();
      expect(signIns).toHaveLength(1);
    }
  );

  test.each(["link", "code"] as const)(
    "dates a login a gift provisioned from its first %s sign-in",
    async (method) => {
      const sentLinks: CapturedMagicLink[] = [];
      const dated: string[] = [];
      const { auth, store } = makeMemoryTestAuth({
        sentLinks,
        signInCodeFlag: Effect.succeed(true),
        dateAccountFromLogin: (accountId) =>
          Effect.sync(() => {
            dated.push(accountId);
          }),
      });
      const email = uniqueEmail("gift-recipient");
      const provisionedAt = new Date("2026-01-02T03:04:05Z");
      const userId = crypto.randomUUID();
      store.user.push({
        id: userId,
        name: "",
        email,
        emailVerified: false,
        createdAt: provisionedAt,
        updatedAt: provisionedAt,
      });
      const signIn = async () => {
        await sendSignInEmail(auth, email);
        const link = sentMagicLink(sentLinks, sentLinks.length - 1);
        const response = await (method === "link"
          ? verifyMagicLink(auth, link)
          : signInWithCode(auth, email, requireSignInCode(link)));
        expect(getSessionCookie(response)).toBeDefined();
        const user = requireValue(store.user[0], "gift recipient login");
        expect(user.emailVerified).toBe(true);
        return new Date(user.createdAt).getTime();
      };

      const signInFrom = Date.now();
      const createdAt = await signIn();
      expect(createdAt).toBeGreaterThanOrEqual(signInFrom);
      expect(dated).toEqual([userId]);

      expect(await signIn()).toBe(createdAt);
      expect(dated).toEqual([userId]);
    }
  );

  test("keeps the verified session when gift recording fails", async () => {
    const sentLinks: CapturedMagicLink[] = [];
    const { auth } = makeMemoryTestAuth({
      sentLinks,
      recordEntryPackGiftSignIn: () =>
        Effect.die("synthetic gift write failure"),
    });
    expect(
      (await sendSignInEmail(auth, uniqueEmail("gift-recorder-failed"))).status
    ).toBe(200);
    const verified = await verifyMagicLink(auth, sentMagicLink(sentLinks));
    expect(verified.status).toBe(302);
    const cookie = sessionCookieHeader(verified);
    const session = await callHandler(auth, "/get-session", {
      headers: { cookie },
    });
    expect(await session.json()).toMatchObject({
      session: { signedInWithCredential: true },
    });
  });
});

// The app's account check reads it, also when it can't read the session.
test("a code's answer names the account, new or known", async () => {
  const sentLinks: CapturedMagicLink[] = [];
  const { auth, store } = makeMemoryTestAuth({
    sentLinks,
    signInCodeFlag: Effect.succeed(true),
  });
  const email = uniqueEmail("code-names-account");
  for (const signIn of [0, 1]) {
    expect((await sendSignInEmail(auth, email)).status).toBe(200);
    const link = sentMagicLink(sentLinks, signIn);
    const verified = await signInWithCode(auth, email, requireSignInCode(link));
    expect(verified.status).toBe(200);
    expect(await verified.json()).toMatchObject({
      user: { id: requireValue(store.user[0], "stored user").id },
    });
  }
});

const expectedSignInBotCheck: VerifyHumanInput = {
  verificationFailurePolicy: "allow",
  verifiedBots: { allow: customerAgentNames },
  callSite: "account.sign-in",
};

const decodeAuthError = Schema.decodeUnknownSync(
  Schema.Struct({ code: Schema.optionalKey(Schema.String) })
);

const SignInEmailTiming = Schema.Struct({ nextSignInEmailAt: Schema.String });
const decodeSignInEmail = Schema.decodeUnknownSync(SignInEmailTiming);
const decodeSignInEmailRefusal = Schema.decodeUnknownSync(
  Schema.Struct({ ...SignInEmailTiming.fields, code: Schema.String })
);
const decodeSessionUser = Schema.decodeUnknownSync(
  Schema.Struct({ user: Schema.Struct({ id: Schema.String }) })
);

const errorCode = async (response: Response) =>
  decodeAuthError(await response.json()).code;

/** Whether the address's one stored code is this code. */
const isStoredCode = async (email: string, code: string) =>
  (
    await database().pool.query<{ value: string }>(
      `select value from auth.verification where identifier = $1`,
      [await digestVerificationKey(`sign-in-otp-${email.toLowerCase()}`)]
    )
  ).rows[0]?.value.startsWith(`${await digestVerificationKey(code)}:`) ?? false;

const sessionCount = async (email: string) =>
  (
    await database().pool.query(
      `select s.id from auth.session s join auth."user" u on u.id = s.user_id
       where u.email = $1`,
      [email.toLowerCase()]
    )
  ).rows.length;

type VerificationWrite = "delete" | "updateMany";
type TestDatabaseAdapterFactory = ReturnType<typeof buildDatabaseAdapter>;

/** The test database adapter, failing chosen verification writes on demand. */
const failingVerificationWrites = () => {
  const fail = new Set<VerificationWrite>();
  const database: TestDatabaseAdapterFactory = (options) => {
    const adapter = buildDatabaseAdapter()(options);
    const failOn =
      <Data extends { readonly model: string }, Result>(
        write: VerificationWrite,
        run: (data: Data) => Promise<Result>
      ) =>
      (data: Data) =>
        fail.has(write) && data.model === "verification"
          ? Promise.reject(new Error("synthetic verification write failure"))
          : run(data);
    return {
      ...adapter,
      delete: failOn("delete", adapter.delete),
      updateMany: failOn("updateMany", adapter.updateMany),
    };
  };
  return { fail, database };
};

type VerificationPause = {
  pauseValue?: string;
  readonly paused: Promise<void>;
  readonly resume: () => void;
};

/**
 * The test database adapter, holding the verification write whose value is
 * `pauseValue` until `resume` is called.
 */
const pausedVerificationCreate = () => {
  const paused = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  const control: VerificationPause & {
    readonly database: TestDatabaseAdapterFactory;
  } = {
    paused: paused.promise,
    resume: resumed.resolve,
    database: (options) => {
      const adapter = buildDatabaseAdapter()(options);
      return {
        ...adapter,
        create: async (data) => {
          const value: unknown = data.data.value;
          if (
            data.model === "verification" &&
            control.pauseValue !== undefined &&
            value === control.pauseValue
          ) {
            paused.resolve();
            await resumed.promise;
          }
          return adapter.create(data);
        },
      };
    },
  };
  return control;
};

/**
 * Holds the verification value `pauseValue` after Better Auth consumes it and
 * before it can write the value back, until `resume` is called.
 */
const pausedVerificationConsume = async (auth: TestAuth) => {
  const paused = Promise.withResolvers<void>();
  const resumed = Promise.withResolvers<void>();
  const control: VerificationPause = {
    paused: paused.promise,
    resume: resumed.resolve,
  };
  const { internalAdapter } = await auth.$context;
  const consume =
    internalAdapter.consumeVerificationValue.bind(internalAdapter);
  internalAdapter.consumeVerificationValue = async (identifier) => {
    const row = await consume(identifier);
    if (control.pauseValue !== undefined && row?.value === control.pauseValue) {
      paused.resolve();
      await resumed.promise;
    }
    return row;
  };
  return control;
};

/**
 * Only the newer email's code signs in, and it ends only its own link: the
 * older link still signs in once.
 */
const expectOnlyNewestCodeSignsIn = async (
  auth: TestAuth,
  email: string,
  links: {
    readonly older: CapturedMagicLink;
    readonly newer: CapturedMagicLink;
  }
) => {
  if (links.older.code !== links.newer.code) {
    const stale = await signInWithCode(
      auth,
      email,
      requireSignInCode(links.older)
    );
    expect(await errorCode(stale)).toBe("INVALID_OTP");
  }
  const fresh = await signInWithCode(
    auth,
    email,
    requireSignInCode(links.newer)
  );
  expect(fresh.status).toBe(200);
  expect(getSessionCookie(fresh)).toBeDefined();

  const newerLink = await verifyMagicLink(auth, links.newer);
  expect(getSessionCookie(newerLink)).toBeUndefined();
  expect(newerLink.headers.get("location") ?? "").toContain(
    "error=INVALID_TOKEN"
  );

  const olderLink = await verifyMagicLink(auth, links.older);
  expect(getSessionCookie(olderLink)).toBeDefined();
};

const verificationIdentifierCount = async (identifier: string) =>
  (
    await database().pool.query(
      `select id from auth.verification where identifier = $1`,
      [await digestVerificationKey(identifier)]
    )
  ).rows.length;

describe("sign-in code gate", () => {
  test("keeps the link-only email with the flag off and says so", async () => {
    const sentLinks: CapturedMagicLink[] = [];
    let botChecks = 0;
    const { auth, store } = makeMemoryTestAuth({
      sentLinks,
      verifyHuman: () =>
        Effect.sync(() => {
          botChecks += 1;
        }),
    });

    const response = await sendSignInEmail(auth, uniqueEmail("code-off"), {
      metadata: { locale: "en-US", signInCode: true },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: true, signInCode: false });
    expect(sentLinks).toHaveLength(1);
    expect(sentMagicLink(sentLinks).code).toBeUndefined();
    expect(store.verification).toHaveLength(1);
    expect(botChecks).toBe(1);
  });

  test("fails closed to link-only when the flag cannot be read", async () => {
    const sentLinks: CapturedMagicLink[] = [];
    const { auth } = makeMemoryTestAuth({
      sentLinks,
      signInCodeFlag: unavailableFlag,
    });

    const response = await sendSignInEmail(auth, uniqueEmail("code-flag-down"));

    expect(await response.json()).toEqual({ status: true, signInCode: false });
    expect(sentMagicLink(sentLinks).code).toBeUndefined();
  });

  test("fails closed to link-only when the gate itself fails", async () => {
    const sentLinks: CapturedMagicLink[] = [];
    const { auth } = makeMemoryTestAuth({
      sentLinks,
      signInCodeFlag: Effect.die(new Error("synthetic gate defect")),
    });

    const response = await sendSignInEmail(
      auth,
      uniqueEmail("code-gate-fails")
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: true, signInCode: false });
    expect(sentLinks).toHaveLength(1);
    expect(sentMagicLink(sentLinks).code).toBeUndefined();
  });

  test("fails closed to link-only when the flag provider can't be built, and the link signs in", async () => {
    const sentLinks: CapturedMagicLink[] = [];
    const { auth, store } = makeMemoryTestAuth({
      sentLinks,
      flagProvider: unbuildableFlagProvider,
    });

    const response = await sendSignInEmail(
      auth,
      uniqueEmail("code-provider-unbuildable")
    );

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: true, signInCode: false });
    expect(sentLinks).toHaveLength(1);
    expect(sentMagicLink(sentLinks).code).toBeUndefined();
    expect(store.verification).toHaveLength(1);

    const verified = await verifyMagicLink(auth, sentMagicLink(sentLinks));
    expect(verified.status).toBe(302);
    expect(getSessionCookie(verified)).toBeDefined();
  });

  test("decides the flag once per sign-in email and not again to sign in", async () => {
    const sentLinks: CapturedMagicLink[] = [];
    let reads = 0;
    const { auth } = makeMemoryTestAuth({
      sentLinks,
      signInCodeFlag: Effect.sync(() => {
        reads += 1;
        return true;
      }),
    });

    await sendSignInEmail(auth, uniqueEmail("code-decided-once"));
    expect(reads).toBe(1);
    expect(sentMagicLink(sentLinks).code).toMatch(/^\d{6}$/);

    const verified = await verifyMagicLink(auth, sentMagicLink(sentLinks));
    expect(verified.status).toBe(302);
    expect(getSessionCookie(verified)).toBeDefined();
    expect(reads).toBe(1);
  });

  test("sends a six-digit code with the link and says so when the flag is on", async () => {
    const sentLinks: CapturedMagicLink[] = [];
    const { auth } = makeMemoryTestAuth({
      sentLinks,
      signInCodeFlag: Effect.succeed(true),
    });

    const response = await sendSignInEmail(auth, uniqueEmail("code-on"), {
      metadata: { locale: "cs-CZ", signInCode: false },
    });

    expect(await response.json()).toEqual({
      status: true,
      signInCode: true,
      nextSignInEmailAt: expect.any(String),
    });
    expect(sentMagicLink(sentLinks).code).toMatch(/^\d{6}$/);
    expect(sentMagicLink(sentLinks).url).toContain("/magic-link/verify");
  });

  test("answers when the address takes its next email while codes are on", async () => {
    const { auth } = makeMemoryTestAuth({
      sentLinks: [],
      signInCodeFlag: Effect.succeed(true),
    });
    const email = uniqueEmail("code-next-email");
    const nextEmailAt = async (response: Response) =>
      Date.parse(decodeSignInEmail(await response.json()).nextSignInEmailAt);

    const sentFrom = Date.now();
    // The server's instant replaces any the client sends.
    const first = await sendSignInEmail(auth, email, {
      metadata: {
        locale: "en-US",
        nextSignInEmailAt: "2000-01-01T00:00:00.000Z",
      },
    });
    const sentUntil = Date.now();
    expect(first.status).toBe(200);
    const firstNext = await nextEmailAt(first);
    expect(firstNext).toBeGreaterThanOrEqual(sentFrom);
    expect(firstNext).toBeLessThanOrEqual(sentUntil);

    for (let send = 1; send < signInEmailLimit.max - 1; send += 1) {
      expect((await sendSignInEmail(auth, email)).status).toBe(200);
    }
    const reachingLimit = await sendSignInEmail(auth, email);
    expect(reachingLimit.status).toBe(200);
    const oldestExpiry = await nextEmailAt(reachingLimit);
    expect(oldestExpiry).toBeGreaterThanOrEqual(
      sentFrom + signInEmailLimit.window * 1000
    );
    expect(oldestExpiry).toBeLessThanOrEqual(
      sentUntil + signInEmailLimit.window * 1000
    );

    const refused = await sendSignInEmail(auth, email);
    expect(refused.status).toBe(429);
    const refusal = decodeSignInEmailRefusal(await refused.json());
    expect(refusal.code).toBe("SIGN_IN_EMAIL_LIMIT_REACHED");
    expect(new Date(refusal.nextSignInEmailAt).toISOString()).toBe(
      refusal.nextSignInEmailAt
    );
    expect(Date.parse(refusal.nextSignInEmailAt)).toBe(oldestExpiry);
  });

  test("omits the next email instant with codes off, whatever the client sends", async () => {
    const { auth } = makeMemoryTestAuth({ sentLinks: [] });

    const response = await sendSignInEmail(auth, uniqueEmail("code-off-next"), {
      metadata: {
        locale: "en-US",
        signInCode: true,
        nextSignInEmailAt: "2026-01-01T00:00:00.000Z",
      },
    });

    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ status: true, signInCode: false });
  });

  test("returns 404 for every email-OTP endpoint except code sign-in", async () => {
    const { auth } = makeMemoryTestAuth();
    const email = uniqueEmail("disabled-otp");

    for (const path of [
      "/email-otp/send-verification-otp",
      "/email-otp/check-verification-otp",
      "/email-otp/verify-email",
      "/email-otp/request-password-reset",
      "/forget-password/email-otp",
      "/email-otp/reset-password",
      "/email-otp/request-email-change",
      "/email-otp/change-email",
    ]) {
      const response = await postJson(auth, path, {
        email,
        otp: "123456",
        type: "sign-in",
      });
      expect({ path, status: response.status }).toEqual({ path, status: 404 });
    }
  });

  test("rejects code sign-in fields beyond the email, code, and callback URL", async () => {
    const sentLinks: CapturedMagicLink[] = [];
    const { auth, store } = makeMemoryTestAuth({
      sentLinks,
      signInCodeFlag: Effect.succeed(true),
    });
    const email = uniqueEmail("code-fields");
    await sendSignInEmail(auth, email);
    const code = requireSignInCode(sentLinks[0]);

    for (const extra of [
      { name: "Injected" },
      { image: "https://example.invalid/a.png" },
      { locale: "cs-CZ" },
      { deletionRequestedAt: new Date().toISOString() },
      { emailVerified: false },
    ]) {
      const response = await postJson(auth, "/sign-in/email-otp", {
        email,
        otp: code,
        ...extra,
      });
      expect(response.status).toBe(400);
    }
    expect(store.user).toHaveLength(0);

    const accepted = await signInWithCode(auth, email, code);
    expect(accepted.status).toBe(200);
    expect(store.user).toHaveLength(1);
    expect(requireValue(store.user[0], "stored user").name).toBe("");
  });

  test("BotID-checks magic-link sends regardless of the flag and code sign-in", async () => {
    const checks: VerifyHumanInput[] = [];
    const bot = (input: VerifyHumanInput) =>
      Effect.suspend(() => {
        checks.push(input);
        return Effect.fail(
          new BotDetectedError({
            message: "Automated request detected",
            reason: "unverified_bot",
          })
        );
      });
    const offSentLinks: CapturedMagicLink[] = [];
    const onSentLinks: CapturedMagicLink[] = [];
    const off = makeMemoryTestAuth({
      sentLinks: offSentLinks,
      verifyHuman: bot,
    });
    const on = makeMemoryTestAuth({
      sentLinks: onSentLinks,
      verifyHuman: bot,
      signInCodeFlag: Effect.succeed(true),
    });

    const blockedLinkOnly = await sendSignInEmail(
      off.auth,
      uniqueEmail("code-bot-off")
    );
    expect(blockedLinkOnly.status).toBe(403);
    expect(await errorCode(blockedLinkOnly)).toBe("BOT_DETECTED");
    expect(offSentLinks).toHaveLength(0);

    const blockedSend = await sendSignInEmail(
      on.auth,
      uniqueEmail("code-bot-on")
    );
    expect(blockedSend.status).toBe(403);
    expect(await errorCode(blockedSend)).toBe("BOT_DETECTED");
    expect(onSentLinks).toHaveLength(0);

    const blockedSignIn = await signInWithCode(
      off.auth,
      uniqueEmail("code-bot-sign-in"),
      "123456"
    );
    expect(blockedSignIn.status).toBe(403);
    expect(await errorCode(blockedSignIn)).toBe("BOT_DETECTED");

    expect(checks).toEqual([
      expectedSignInBotCheck,
      expectedSignInBotCheck,
      expectedSignInBotCheck,
    ]);
  });
});

describe.skipIf(!testDatabase)(
  "sign-in codes on the migrated disposable Postgres",
  () => {
    const makeCodeAuth = (sentLinks: CapturedMagicLink[]) =>
      makeTestAuth({ sentLinks, signInCodeFlag: Effect.succeed(true) });

    test("signs the app in with the emailed code and hands it the session cookie", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeCodeAuth(sentLinks);
      const email = uniqueEmail("code-native");
      const callbackURL = "deskohub://account";
      const nativePost = (path: string, body: AuthRequestBody) =>
        callNativeHandler(auth, path, {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-vercel-forwarded-for": uniqueIp(),
          },
          body: JSON.stringify(body),
        });

      const sent = await nativePost("/sign-in/magic-link", {
        email,
        callbackURL,
      });
      expect(await sent.json()).toEqual({
        status: true,
        signInCode: true,
        nextSignInEmailAt: expect.any(String),
      });
      const response = await nativePost("/sign-in/email-otp", {
        email,
        otp: sentMagicLink(sentLinks).code,
        callbackURL,
      });

      // The app reads the session from the response; nothing redirects.
      expect(response.status).toBe(200);
      expect(response.headers.get("location")).toBeNull();
      expect(await sessionCount(email)).toBe(1);
      const session = await callNativeHandler(auth, "/get-session", {
        headers: { cookie: sessionCookieHeader(response) },
      });
      const userId = requireValue(await userIdForEmail(email), "auth user ID");
      expect(decodeSessionUser(await session.json()).user.id).toBe(userId);
    });

    test("signs in with the code read from the rendered email, as the browser sends it", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeCodeAuth(sentLinks);
      const email = uniqueEmail("code-round-trip");
      // The browser's return-window callback and request shapes.
      const callbackURL = `/cs-CZ/auth/callback?attempt=${crypto.randomUUID()}`;

      const sent = await sendSignInEmail(auth, email, {
        callbackURL,
        metadata: { locale: "cs-CZ" },
      });
      expect(await sent.json()).toEqual({
        status: true,
        signInCode: true,
        nextSignInEmailAt: expect.any(String),
      });
      const captured = sentMagicLink(sentLinks);
      expect(captured.metadata).toEqual({
        locale: "cs-CZ",
        signInCode: true,
        nextSignInEmailAt: expect.any(String),
        // A browser sign-in email is no app sign-in attempt.
        signInAttempt: false,
      });

      const { text } = await Effect.runPromise(
        renderMagicLinkEmail({
          email,
          url: captured.url,
          code: captured.code,
          locale: "cs-CZ",
        })
      );
      const [code] = text.match(/^[ \t]*\d{6}[ \t]*$/gm) ?? [];
      const response = await signInWithCode(
        auth,
        email,
        requireValue(code, "rendered sign-in code").trim(),
        callbackURL
      );

      expect(response.status).toBe(200);
      expect(getSessionCookie(response)).toBeDefined();
      expect(await sessionCount(email)).toBe(1);
      const user = await database().pool.query<{ locale: string | null }>(
        `select locale from auth."user" where email = $1`,
        [email.toLowerCase()]
      );
      expect(user.rows).toEqual([{ locale: "cs-CZ" }]);
    });

    test("creates a new account through the code with the callback locale", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeCodeAuth(sentLinks);
      const email = uniqueEmail("code-signup");

      await sendSignInEmail(auth, email, {
        callbackURL: "/cs-CZ/auth/callback",
      });
      const response = await signInWithCode(
        auth,
        email,
        requireSignInCode(sentLinks[0]),
        "/cs-CZ/auth/callback"
      );

      expect(response.status).toBe(200);
      expect(getSessionCookie(response)).toBeDefined();
      const user = await database().pool.query<{
        locale: string | null;
        email_verified: boolean;
        name: string;
      }>(
        `select locale, email_verified, name from auth."user" where email = $1`,
        [email.toLowerCase()]
      );
      expect(user.rows).toEqual([
        { locale: "cs-CZ", email_verified: true, name: "" },
      ]);
    });

    test("using the code removes the link sent with it", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeCodeAuth(sentLinks);
      const email = uniqueEmail("code-ends-link");

      await sendSignInEmail(auth, email);
      const signedIn = await signInWithCode(
        auth,
        email,
        requireSignInCode(sentLinks[0])
      );
      expect(signedIn.status).toBe(200);

      const link = await verifyMagicLink(auth, sentMagicLink(sentLinks));
      expect(getSessionCookie(link)).toBeUndefined();
      expect(link.headers.get("location") ?? "").toContain(
        "error=INVALID_TOKEN"
      );
    });

    test("using the link removes the code sent with it", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeCodeAuth(sentLinks);
      const email = uniqueEmail("link-ends-code");

      await sendSignInEmail(auth, email);
      const link = await verifyMagicLink(auth, sentMagicLink(sentLinks));
      expect(getSessionCookie(link)).toBeDefined();

      const code = await signInWithCode(
        auth,
        email,
        requireSignInCode(sentLinks[0])
      );
      expect(code.status).toBe(400);
      expect(await errorCode(code)).toBe("INVALID_OTP");
      expect(await verificationIdentifierCount(`sign-in-otp-${email}`)).toBe(0);
    });

    test("a new email replaces the older code without duplicate rows and keeps older links", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeCodeAuth(sentLinks);
      const email = uniqueEmail("code-resend");

      expect((await sendSignInEmail(auth, email)).status).toBe(200);
      expect((await sendSignInEmail(auth, email)).status).toBe(200);
      expect(await verificationIdentifierCount(`sign-in-otp-${email}`)).toBe(1);
      await expectOnlyNewestCodeSignsIn(auth, email, {
        older: sentMagicLink(sentLinks),
        newer: sentMagicLink(sentLinks, 1),
      });
    });

    test("concurrent sign-in emails leave one code that ends only its own link", async () => {
      for (let round = 0; round < 5; round += 1) {
        const sentLinks: CapturedMagicLink[] = [];
        const auth = makeCodeAuth(sentLinks);
        const email = uniqueEmail("code-concurrent-send");

        const sends = await Promise.all([
          sendSignInEmail(auth, email),
          sendSignInEmail(auth, email),
        ]);
        expect(sends.map(({ status }) => status)).toEqual([200, 200]);
        expect(await verificationIdentifierCount(`sign-in-otp-${email}`)).toBe(
          1
        );

        const first = sentMagicLink(sentLinks);
        const second = sentMagicLink(sentLinks, 1);
        const firstIsNewer = await isStoredCode(
          email,
          requireSignInCode(first)
        );
        await expectOnlyNewestCodeSignsIn(
          auth,
          email,
          firstIsNewer
            ? { older: second, newer: first }
            : { older: first, newer: second }
        );
      }
    });

    test("a link and its code used at once sign in exactly once", async () => {
      for (let round = 0; round < 10; round += 1) {
        const sentLinks: CapturedMagicLink[] = [];
        const auth = makeCodeAuth(sentLinks);
        const email = uniqueEmail("code-link-race");

        // An existing account: neither path creates the user.
        await sendSignInEmail(auth, email);
        expect(
          getSessionCookie(
            await verifyMagicLink(auth, sentMagicLink(sentLinks))
          )
        ).toBeDefined();
        await sendSignInEmail(auth, email);
        const link = sentMagicLink(sentLinks, 1);

        const [linkResponse, codeResponse] = await Promise.all([
          verifyMagicLink(auth, link),
          signInWithCode(auth, email, requireSignInCode(link)),
        ]);

        const signedIn = [linkResponse, codeResponse].filter((response) =>
          getSessionCookie(response)
        );
        expect(signedIn).toHaveLength(1);
        expect(await sessionCount(email)).toBe(2);
        if (getSessionCookie(linkResponse)) {
          expect(await errorCode(codeResponse)).toBe("INVALID_OTP");
        } else {
          expect(linkResponse.headers.get("location") ?? "").toContain(
            "error=INVALID_TOKEN"
          );
        }
      }
    });

    test("an older code that a wrong guess restores after a newer email cannot sign in", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const restore = pausedVerificationCreate();
      const auth = makeTestAuth({
        sentLinks,
        signInCodeFlag: Effect.succeed(true),
        database: restore.database,
        createCustomerAccount: realCreateCustomerAccount,
      });
      const email = uniqueEmail("code-restore-race");

      await sendSignInEmail(auth, email);
      const older = sentMagicLink(sentLinks);
      const olderCode = requireSignInCode(older);
      // Better Auth consumes the code on a wrong guess and writes it back
      // with one attempt counted; the write-back waits here.
      restore.pauseValue = `${await digestVerificationKey(olderCode)}:1`;
      const wrongGuess = signInWithCode(auth, email, wrongCode(olderCode));
      await restore.paused;

      try {
        await sendSignInEmail(auth, email);
        const newer = await signInWithCode(
          auth,
          email,
          requireSignInCode(sentLinks[1])
        );
        expect(getSessionCookie(newer)).toBeDefined();
      } finally {
        restore.resume();
      }
      expect(await errorCode(await wrongGuess)).toBe("INVALID_OTP");

      const stale = await signInWithCode(auth, email, olderCode);
      expect(await errorCode(stale)).toBe("INVALID_OTP");
      expect(await sessionCount(email)).toBe(1);

      const olderLink = await verifyMagicLink(auth, older);
      expect(getSessionCookie(olderLink)).toBeDefined();
    });

    test("an older code that a wrong guess writes back after a newer email cannot displace the newer code", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({
        sentLinks,
        signInCodeFlag: Effect.succeed(true),
      });
      const consume = await pausedVerificationConsume(auth);
      const email = uniqueEmail("code-restore-displace");

      await sendSignInEmail(auth, email);
      const olderCode = requireSignInCode(sentLinks[0]);
      // The wrong guess consumes the older code and waits before Better Auth
      // writes it back, so the write-back lands after the newer email.
      consume.pauseValue = `${await digestVerificationKey(olderCode)}:0`;
      const wrongGuess = signInWithCode(auth, email, wrongCode(olderCode));
      await consume.paused;

      try {
        await sendSignInEmail(auth, email);
      } finally {
        consume.resume();
      }
      expect(await errorCode(await wrongGuess)).toBe("INVALID_OTP");

      const newer = await signInWithCode(
        auth,
        email,
        requireSignInCode(sentLinks[1])
      );
      expect(newer.status).toBe(200);
      expect(getSessionCookie(newer)).toBeDefined();

      const stale = await signInWithCode(auth, email, olderCode);
      expect(await errorCode(stale)).toBe("INVALID_OTP");
      expect(await sessionCount(email)).toBe(1);
    });

    test("clock skew wider than the gap between two emails can displace the newer code, but fails safe until a new email", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeTestAuth({
        sentLinks,
        signInCodeFlag: Effect.succeed(true),
      });
      const consume = await pausedVerificationConsume(auth);
      const email = uniqueEmail("code-restore-skew");

      await sendSignInEmail(auth, email);
      const olderCode = requireSignInCode(sentLinks[0]);
      consume.pauseValue = `${await digestVerificationKey(olderCode)}:0`;
      const wrongGuess = signInWithCode(auth, email, wrongCode(olderCode));
      await consume.paused;

      try {
        await sendSignInEmail(auth, email);
        // The instance that issued the newer code runs a minute behind the
        // one that issued the older code, so the older code's write-back is
        // dated after it.
        await database().pool.query(
          `update auth.verification
           set created_at = created_at - interval '60 seconds'
           where identifier = $1`,
          [await digestVerificationKey(`sign-in-otp-${email.toLowerCase()}`)]
        );
      } finally {
        consume.resume();
      }
      expect(await errorCode(await wrongGuess)).toBe("INVALID_OTP");

      const newer = await signInWithCode(
        auth,
        email,
        requireSignInCode(sentLinks[1])
      );
      expect(await errorCode(newer)).toBe("INVALID_OTP");
      const stale = await signInWithCode(auth, email, olderCode);
      expect(await errorCode(stale)).toBe("INVALID_OTP");
      expect(await sessionCount(email)).toBe(0);

      await sendSignInEmail(auth, email);
      const fresh = await signInWithCode(
        auth,
        email,
        requireSignInCode(sentLinks[2])
      );
      expect(fresh.status).toBe(200);
      expect(getSessionCookie(fresh)).toBeDefined();
      expect(await sessionCount(email)).toBe(1);
    });

    test("a code sign-in that cannot take its claim creates no session", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const failing = failingVerificationWrites();
      const auth = makeTestAuth({
        sentLinks,
        signInCodeFlag: Effect.succeed(true),
        database: failing.database,
        createCustomerAccount: realCreateCustomerAccount,
      });
      const email = uniqueEmail("code-claim-failure");

      await sendSignInEmail(auth, email);
      failing.fail.add("updateMany");
      const code = await signInWithCode(
        auth,
        email,
        requireSignInCode(sentLinks[0])
      );
      failing.fail.clear();

      expect(code.status).toBe(500);
      expect(getSessionCookie(code)).toBeUndefined();
      expect(await sessionCount(email)).toBe(0);
    });

    test("a link whose code signed in fails when it cannot be revoked", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const failing = failingVerificationWrites();
      const auth = makeTestAuth({
        sentLinks,
        signInCodeFlag: Effect.succeed(true),
        database: failing.database,
        createCustomerAccount: realCreateCustomerAccount,
      });
      const email = uniqueEmail("link-revoke-failure");

      await sendSignInEmail(auth, email);
      const code = await signInWithCode(
        auth,
        email,
        requireSignInCode(sentLinks[0])
      );
      expect(getSessionCookie(code)).toBeDefined();

      failing.fail.add("delete");
      const link = await verifyMagicLink(auth, sentMagicLink(sentLinks));
      failing.fail.clear();

      expect(link.status).toBe(500);
      expect(getSessionCookie(link)).toBeUndefined();
      expect(await sessionCount(email)).toBe(1);
    });

    test("rate limits code sign-ins per IP through the shared database", async () => {
      const authA = makeCodeAuth([]);
      const authB = makeCodeAuth([]);
      const ip = uniqueIp();
      const attempt = (auth: TestAuth) =>
        postJson(
          auth,
          "/sign-in/email-otp",
          { email: uniqueEmail("code-rate"), otp: "000000" },
          { "x-vercel-forwarded-for": ip }
        );

      for (let index = 0; index < 10; index += 1) {
        const response = await attempt(index % 2 === 0 ? authA : authB);
        expect(response.status).toBe(400);
      }

      const blocked = await attempt(authB);
      expect(blocked.status).toBe(429);
      expect(blocked.headers.get("x-retry-after")).toBeTruthy();
      const rateRows = await database().pool.query(
        `select key from auth.rate_limit where key = $1`,
        [`${ip}|/sign-in/email-otp`]
      );
      expect(rateRows.rows).toHaveLength(1);

      const otherIp = await postJson(authA, "/sign-in/email-otp", {
        email: uniqueEmail("code-rate"),
        otp: "000000",
      });
      expect(otherIp.status).toBe(400);
    });

    test("burns the code after five wrong attempts", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const auth = makeCodeAuth(sentLinks);
      const email = uniqueEmail("code-attempts");

      await sendSignInEmail(auth, email);
      const code = requireSignInCode(sentLinks[0]);

      for (let attempt = 0; attempt < 5; attempt += 1) {
        const wrong = await signInWithCode(auth, email, wrongCode(code));
        expect(await errorCode(wrong)).toBe("INVALID_OTP");
      }
      const exhausted = await signInWithCode(auth, email, code);
      expect(exhausted.status).toBe(403);
      expect(await errorCode(exhausted)).toBe("TOO_MANY_ATTEMPTS");

      const burned = await signInWithCode(auth, email, code);
      expect(await errorCode(burned)).toBe("INVALID_OTP");
      expect(await userIdForEmail(email.toLowerCase())).toBeUndefined();
    });

    test("caps sign-in emails per address only while codes are on", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      const checks: VerifyHumanInput[] = [];
      const auth = makeTestAuth({
        sentLinks,
        signInCodeFlag: Effect.succeed(true),
        verifyHuman: (input) =>
          Effect.sync(() => {
            checks.push(input);
          }),
      });
      const email = uniqueEmail("code-cap-on");

      const sentFrom = Date.now();
      for (let send = 0; send < signInEmailLimit.max; send += 1) {
        const accepted = await sendSignInEmail(auth, email);
        expect(accepted.status).toBe(200);
      }
      const capped = await sendSignInEmail(auth, email.toUpperCase());
      expect(capped.status).toBe(429);
      const refusal = decodeSignInEmailRefusal(await capped.json());
      expect(refusal.code).toBe("SIGN_IN_EMAIL_LIMIT_REACHED");
      // The oldest send's expiry, read back from the database.
      const nextEmailAt = Date.parse(refusal.nextSignInEmailAt);
      expect(nextEmailAt).toBeGreaterThanOrEqual(
        sentFrom + signInEmailLimit.window * 1000
      );
      expect(nextEmailAt).toBeLessThanOrEqual(
        Date.now() + signInEmailLimit.window * 1000
      );
      expect(sentLinks).toHaveLength(signInEmailLimit.max);
      expect(checks).toEqual(
        Array.from(
          { length: signInEmailLimit.max + 1 },
          () => expectedSignInBotCheck
        )
      );

      // Rejected sends don't extend the window; aged-out sends free it.
      await database().pool.query(
        `update auth.verification set expires_at = now() - interval '1 second'
         where identifier = $1`,
        [`sign-in-email-${await digestVerificationKey(email.toLowerCase())}`]
      );
      expect((await sendSignInEmail(auth, email)).status).toBe(200);
      expect(checks).toHaveLength(signInEmailLimit.max + 2);

      const linkOnlySentLinks: CapturedMagicLink[] = [];
      const linkOnlyChecks: VerifyHumanInput[] = [];
      const linkOnly = makeTestAuth({
        sentLinks: linkOnlySentLinks,
        signInCodeFlag: Effect.succeed(false),
        verifyHuman: (input) =>
          Effect.sync(() => {
            linkOnlyChecks.push(input);
          }),
      });
      // Counted, these sends would push the same address past its cap.
      for (let send = 0; send <= signInEmailLimit.max; send += 1) {
        const response = await sendSignInEmail(linkOnly, email);
        expect(response.status).toBe(200);
        expect(await errorCode(response)).not.toBe(
          "SIGN_IN_EMAIL_LIMIT_REACHED"
        );
      }
      expect(linkOnlySentLinks).toHaveLength(signInEmailLimit.max + 1);
      expect(linkOnlyChecks).toEqual(
        Array.from(
          { length: signInEmailLimit.max + 1 },
          () => expectedSignInBotCheck
        )
      );
    });

    test("a code sign-in satisfies the fresh session that deletion requires", async () => {
      const sentLinks: CapturedMagicLink[] = [];
      let deletions = 0;
      const auth = makeTestAuth({
        sentLinks,
        signInCodeFlag: Effect.succeed(true),
        accountDeletion: testAccountDeletion(() =>
          Effect.sync(() => {
            deletions += 1;
          })
        ),
      });
      const email = uniqueEmail("code-reauth");

      await sendSignInEmail(auth, email);
      const first = await signInWithCode(
        auth,
        email,
        requireSignInCode(sentLinks[0])
      );
      const staleCookie = sessionCookieHeader(first);
      const userId = requireValue(
        await userIdForEmail(email.toLowerCase()),
        "auth user ID"
      );
      await database().pool.query(
        `update auth.session set created_at = now() - interval '20 minutes' where user_id = $1`,
        [userId]
      );

      const stale = await postJson(
        auth,
        "/delete-user",
        {},
        { cookie: staleCookie }
      );
      expect(stale.status).toBe(400);

      await sendSignInEmail(auth, email);
      const reauthenticated = await signInWithCode(
        auth,
        email,
        requireSignInCode(sentLinks[1])
      );
      const freshCookie = sessionCookieHeader(reauthenticated);
      const deleted = await postJson(
        auth,
        "/delete-user",
        {},
        { cookie: freshCookie }
      );

      expect(deleted.status).toBe(200);
      expect(deletions).toBe(1);
      expect(await userIdForEmail(email.toLowerCase())).toBeUndefined();
    });
  }
);
