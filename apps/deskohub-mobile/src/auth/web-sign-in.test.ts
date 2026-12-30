import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { customerSignInLocaleHeader } from "@deskohub/workspace-customer-api/customer-locale";
import { parseJSON } from "better-auth/client";
import { DateTime, Effect, Exit, Fiber, Option } from "effect";
import { TestClock } from "effect/testing";
import { analytics } from "../analytics/analytics";
import { toAuthSessionState } from "./auth-session-state";
import { signedInAs } from "./signed-in-as";

type SessionRead = () => Promise<{
  readonly data: {
    readonly user: { readonly id: string };
    readonly session: { readonly id: string };
  } | null;
  readonly error: { readonly status?: number; readonly code?: string } | null;
}>;

let readSession: SessionRead = async () => ({ data: null, error: null });
/** Every session read fails, whatever session the browser holds. */
let readsFail = false;
let signOuts = 0;
/** How often the page was made to read its own session again. */
let pageReads = 0;
/** How the page's own read goes on once started. */
let pageRead: () => Promise<void> = async () => undefined;
type PageListener = (page: { readonly isRefetching: boolean }) => void;
const pageListeners = new Set<PageListener>();
/** How many sign-outs fail before the server answers one. */
let failingSignOuts = 0;
/** A session read's answer for the account's session. */
const sessionOf = (id: string) => ({
  data: { user: { id }, session: { id: `session-${id}` } },
  error: null,
});
/** The account a verified magic link or code signs the browser in to. */
let linkAccount = "bob";
/** Whether a sign-in's answer names that account, as the server's does. */
let answersName = true;
/** The app locale each code or link request named. */
let namedLocales: Array<string | undefined> = [];

interface FetchOptions {
  readonly headers?: Readonly<Record<string, string>>;
}

const recordLocale = (fetchOptions: FetchOptions | undefined) => {
  namedLocales.push(fetchOptions?.headers?.[customerSignInLocaleHeader]);
};
/** What the server answers a sign-in email request with. */
let emailSent: unknown = { status: true, signInCode: true };
/** The error the server answers a sign-in email request with instead. */
let emailRefused: Readonly<Record<string, unknown>> | null = null;
/** Holds the sign-in email answer until the test releases it. */
let emailAnswerHeld: Promise<void> = Promise.resolve();
/** Settles once the page asked the server for a sign-in email. */
let emailRequested: () => void = () => undefined;

/** The return URIs the page asked the server to mint a handoff for. */
let mintedFor: Array<string> = [];

/** The sign-in status bodies the page sent, and the server's next answer. */
let statusAsked: Array<unknown> = [];
let statusAnswer: {
  readonly data: unknown;
  readonly error: Readonly<Record<string, unknown>> | null;
} = { data: { completed: false }, error: null };

/**
 * An answer body as Better Auth's client hands it over: parsed by its own
 * JSON parser, which revives ISO 8601 strings into `Date`s.
 */
const asClientReads = <A>(body: A): A => parseJSON<A>(JSON.stringify(body));

mock.module("./auth-client.web", () => ({
  authClient: {
    $fetch: async (
      path: string,
      { body }: { readonly body: { readonly return_uri: string } }
    ) => {
      if (path === "/sign-in-attempt/status") {
        statusAsked.push(body);
        return statusAnswer;
      }
      if (path !== "/native-handoff/mint") throw new Error(path);
      mintedFor.push(body.return_uri);
      return {
        data: { url: `${body.return_uri}?code=handoff&state=attempt` },
        error: null,
      };
    },
    getSession: async () =>
      readsFail ? { data: null, error: { status: 503 } } : readSession(),
    $store: {
      atoms: {
        session: {
          get: () => ({
            refetch: async () => {
              pageReads += 1;
              await pageRead();
              for (const settled of pageListeners) {
                settled({ isRefetching: false });
              }
            },
          }),
          listen: (listener: PageListener) => {
            pageListeners.add(listener);
            return () => pageListeners.delete(listener);
          },
        },
      },
    },
    signIn: {
      magicLink: async () => {
        emailRequested();
        await emailAnswerHeld;
        return emailRefused === null
          ? { data: asClientReads(emailSent), error: null }
          : { data: null, error: asClientReads(emailRefused) };
      },
      emailOtp: async ({
        fetchOptions,
      }: {
        readonly fetchOptions?: FetchOptions;
      }) => {
        recordLocale(fetchOptions);
        readSession = async () => sessionOf(linkAccount);
        return {
          data: answersName ? { token: "t", user: { id: linkAccount } } : {},
          error: null,
        };
      },
    },
    magicLink: {
      verify: async ({
        query,
        fetchOptions,
      }: {
        readonly query: { readonly token: string };
        readonly fetchOptions?: FetchOptions;
      }) => {
        recordLocale(fetchOptions);
        if (query.token === "used") {
          return { data: null, error: { status: 400, code: "INVALID_TOKEN" } };
        }
        // The server refuses another account's link while this browser is
        // signed in, and leaves its session as it was.
        if (query.token === "another-account") {
          return {
            data: null,
            error: { status: 403, code: "ACCOUNT_SWITCH_REFUSED" },
          };
        }
        readSession = async () => sessionOf(linkAccount);
        return {
          data: answersName
            ? { token: "t", ...sessionOf(linkAccount).data }
            : {},
          error: null,
        };
      },
    },
    signOut: async () => {
      signOuts += 1;
      if (signOuts <= failingSignOuts) {
        return { data: null, error: { status: 503 } };
      }
      readSession = async () => ({ data: null, error: null });
      return { data: { success: true }, error: null };
    },
  },
}));

const {
  finishSignIn,
  isSignInAttemptCompleted,
  completeWebCodeSignIn,
  completeWebMagicLink,
  completeWebPasskeySignIn,
  confirmWebAccount,
  prepareNativeHandoffEmail,
  prepareReauthenticationEmail,
  reauthenticationExpectation,
  sendSignInEmail,
  signInEmailField,
  appAccountEmail,
} = await import("./web-sign-in");
const {
  clearReauthenticatingUser,
  loadReauthentication,
  loadReauthenticatingUser,
  saveReauthenticatingUser,
  takeCompletedReauthentication,
} = await import("./web-reauthentication-store");
const { refusedSession } = await import("./refused-session");

/** A browser `localStorage`, or one that refuses access. */
const useStorage = (available: boolean) => {
  const stored = new Map<string, string>();
  const refuse = () => {
    throw new DOMException("denied", "SecurityError");
  };
  Object.assign(globalThis, {
    localStorage: available
      ? {
          getItem: (key: string) => stored.get(key) ?? null,
          setItem: (key: string, value: string) => void stored.set(key, value),
          removeItem: (key: string) => void stored.delete(key),
        }
      : { getItem: refuse, setItem: refuse, removeItem: refuse },
  });
};

const reasonOf = async (
  expectation: Parameters<typeof confirmWebAccount>[0]
): Promise<string | undefined> => {
  const exit = await Effect.runPromiseExit(
    confirmWebAccount(expectation, Option.none())
  );
  return Exit.isSuccess(exit)
    ? undefined
    : Option.getOrUndefined(Exit.findErrorOption(exit))?.reason;
};

afterEach(() => {
  Reflect.deleteProperty(globalThis, "localStorage");
});

beforeEach(() => {
  mintedFor = [];
  statusAsked = [];
  statusAnswer = { data: { completed: false }, error: null };
  namedLocales = [];
  signOuts = 0;
  pageReads = 0;
  pageRead = async () => undefined;
  failingSignOuts = 0;
  linkAccount = "bob";
  readsFail = false;
  answersName = true;
  emailSent = { status: true, signInCode: true };
  emailRefused = null;
  emailAnswerHeld = Promise.resolve();
  emailRequested = () => undefined;
  readSession = async () => sessionOf("ada");
});

describe("confirmWebAccount", () => {
  test("an ordinary sign-in isn't checked", async () => {
    readSession = async () => {
      throw new Error("not called");
    };
    expect(await reasonOf({ kind: "none" })).toBeUndefined();
    expect(signOuts).toBe(0);
  });

  test("accepts the account the reauthentication started from", async () => {
    expect(await reasonOf({ kind: "account", userId: "ada" })).toBeUndefined();
    expect(signOuts).toBe(0);
  });

  test("signs out and refuses another account", async () => {
    expect(await reasonOf({ kind: "account", userId: "bob" })).toBe(
      "account-switch"
    );
    expect(signOuts).toBe(1);
  });

  test("refuses a sign-in that left no session", async () => {
    readSession = async () => ({ data: null, error: null });
    expect(await reasonOf({ kind: "account", userId: "ada" })).toBe(
      "reauthentication-unconfirmed"
    );
  });

  test("signs out and refuses when the expected account is unknown", async () => {
    expect(await reasonOf({ kind: "unrecoverable" })).toBe(
      "reauthentication-unconfirmed"
    );
    expect(signOuts).toBe(1);
  });
});

describe("a refused account whose sign-out fails", () => {
  const bob: Parameters<typeof confirmWebAccount>[0] = {
    kind: "account",
    userId: "bob",
  };
  beforeEach(() => useStorage(true));

  test("is signed out again after a passing failure", async () => {
    failingSignOuts = 1;
    expect(await reasonOf(bob)).toBe("account-switch");
    expect(signOuts).toBe(2);
  });

  test("says whether signing out worked", async () => {
    const signedOut = async () =>
      Option.getOrUndefined(
        Exit.findErrorOption(
          await Effect.runPromiseExit(confirmWebAccount(bob, Option.none()))
        )
      )?.signedOut;
    expect(await signedOut()).toBe(true);
    readSession = async () => sessionOf("ada");
    failingSignOuts = Number.POSITIVE_INFINITY;
    expect(await signedOut()).toBe(false);
  });

  test("stays recorded as refused while signing out keeps failing", async () => {
    failingSignOuts = Number.POSITIVE_INFINITY;
    expect(await reasonOf(bob)).toBe("account-switch");
    expect(refusedSession()).toBe("session-ada");
  });

  test("is recorded for this page when the browser refuses storage", async () => {
    useStorage(false);
    failingSignOuts = Number.POSITIVE_INFINITY;
    await reasonOf(bob);
    expect(refusedSession()).toBe("session-ada");
    // Recorded again once storage works, so it doesn't outlast this test.
    useStorage(true);
    await reasonOf(bob);
  });

  test("never stands in the way of another session or of a failed read", async () => {
    await reasonOf(bob);
    const opened = (id: string) =>
      toAuthSessionState(
        {
          data: {
            user: { id, email: testEmailAddress(id) },
            session: { id: `session-${id}`, createdAt: new Date(0) },
          },
          isPending: false,
        },
        refusedSession()
      ).status;
    expect(opened("ada")).toBe("refused");
    expect(opened("bob")).toBe("signed-in");
    expect(
      toAuthSessionState(
        { data: null, isPending: false, error: { status: 503 } },
        refusedSession()
      ).status
    ).toBe("unconfirmed");
  });
});

describe("a reauthentication's sign-in", () => {
  const ada = { kind: "account", userId: "ada" } as const;
  /** What the browser's app opens on a page load once the server answers. */
  const opened = async () => {
    const { data, error } = await readSession();
    return toAuthSessionState(
      {
        data: data && {
          user: { ...data.user, email: testEmailAddress(data.user.id) },
          session: { ...data.session, createdAt: new Date(0) },
        },
        isPending: false,
        error,
      },
      refusedSession()
    ).status;
  };
  const methods = {
    link: () =>
      completeWebMagicLink(
        "token",
        { nativePending: false, storedUserId: Option.some("ada") },
        "en-US"
      ),
    code: () =>
      completeWebCodeSignIn(testEmailAddress("ada"), "123456", ada, "en-US"),
    // Its ceremony signed the browser in before the page checks it.
    passkey: () => {
      readSession = async () => sessionOf(linkAccount);
      return completeWebPasskeySignIn(
        ada,
        signedInAs(answersName ? sessionOf(linkAccount).data : {})
      );
    },
  };
  const each = (["link", "code", "passkey"] as const).map(
    (method) => [method] as const
  );
  /** Signs in; `undefined` once accepted, or while the page still waits. */
  const signIn = async (method: keyof typeof methods) => {
    const exit = await Effect.runPromiseExit(
      methods[method]().pipe(Effect.timeoutOption("3 seconds"))
    );
    return Option.getOrUndefined(Exit.findErrorOption(exit))?.reason;
  };
  beforeEach(() => {
    useStorage(true);
    readsFail = true;
  });

  test.each(each)(
    "as another account by %s is signed out without a read, so neither a reload nor a second tab opens it",
    async (method) => {
      const firstTab = signIn(method);
      // The second tab opens while the first may still be checking.
      await Effect.runPromise(Effect.sleep("50 millis"));
      expect(await opened()).toBe("signed-out");
      expect(await firstTab).toBe("account-switch");
      expect(await opened()).toBe("signed-out");
    }
  );

  test.each(each)(
    "as its own account by %s needs no read and no sign-out",
    async (method) => {
      linkAccount = "ada";
      expect(await signIn(method)).toBeUndefined();
      expect(signOuts).toBe(0);
      // The link's page waits for its session itself.
      expect(pageReads).toBe(method === "link" ? 0 : 1);
      expect(await opened()).toBe("signed-in");
    }
  );

  test.each(each)(
    "as another account by %s stays refused after a reload when signing out fails",
    async (method) => {
      readsFail = false;
      failingSignOuts = Number.POSITIVE_INFINITY;
      expect(await signIn(method)).toBe("account-switch");
      expect(await opened()).toBe("refused");
    }
  );

  test.each(["link", "passkey"] as const)(
    "as another account by %s stays refused even when no read answers either",
    async (method) => {
      failingSignOuts = Number.POSITIVE_INFINITY;
      expect(await signIn(method)).toBe("account-switch");
      expect(await opened()).toBe("refused");
    }
  );

  // No answer of ours looks like this; something in between would send it.
  test.each(each)(
    "by %s whose answer names nobody is settled by a read",
    async (method) => {
      answersName = false;
      readsFail = false;
      expect(await signIn(method)).toBe("account-switch");
      linkAccount = "ada";
      expect(await signIn(method)).toBeUndefined();
    }
  );

  test.each(each)(
    "by %s is signed out when neither its answer nor a read names anyone",
    async (method) => {
      answersName = false;
      expect(await signIn(method)).toBe("reauthentication-unconfirmed");
      expect(await opened()).toBe("signed-out");
    }
  );

  test("of an unknown account leaves nothing refused when signing out fails", async () => {
    failingSignOuts = Number.POSITIVE_INFINITY;
    const exit = await Effect.runPromiseExit(
      completeWebCodeSignIn(
        testEmailAddress("ada"),
        "123456",
        { kind: "unrecoverable" },
        "en-US"
      )
    );
    expect(Option.getOrUndefined(Exit.findErrorOption(exit))?.reason).toBe(
      "reauthentication-unconfirmed"
    );
    expect(await opened()).toBe("signed-in");
  });

  test("waits no longer than a few seconds for the page's own read", async () => {
    linkAccount = "ada";
    pageRead = () => new Promise(() => undefined);
    const accepted = await Effect.gen(function* () {
      const signingIn = yield* Effect.forkChild(methods.code());
      yield* Effect.promise(() => Effect.runPromise(Effect.sleep("20 millis")));
      yield* TestClock.adjust("5 seconds");
      return yield* Fiber.await(signingIn);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(Exit.isSuccess(accepted)).toBe(true);
  });
});

describe("reauthenticationExpectation", () => {
  test("expects nothing of an ordinary sign-in", () => {
    expect(
      reauthenticationExpectation({
        reauthenticating: false,
        sessionUserId: "ada",
        storedUserId: Option.some("ada"),
      })
    ).toEqual({ kind: "none" });
  });

  test("prefers the page's own session, then storage", () => {
    expect(
      reauthenticationExpectation({
        reauthenticating: true,
        sessionUserId: "ada",
        storedUserId: Option.some("bob"),
      })
    ).toEqual({ kind: "account", userId: "ada" });
    expect(
      reauthenticationExpectation({
        reauthenticating: true,
        sessionUserId: undefined,
        storedUserId: Option.some("bob"),
      })
    ).toEqual({ kind: "account", userId: "bob" });
  });

  test("fails closed when storage lost or expired the account", () => {
    expect(
      reauthenticationExpectation({
        reauthenticating: true,
        sessionUserId: undefined,
        storedUserId: Option.none(),
      })
    ).toEqual({ kind: "unrecoverable" });
  });
});

describe("signInEmailField", () => {
  const user = { id: "ada", email: testEmailAddress("ada") };

  test("locks a reauthentication to the page's signed-in account", () => {
    expect(
      signInEmailField({ reauthenticating: true, pageSession: { user } })
    ).toEqual({ kind: "locked", email: user.email });
  });

  test("sends nothing before the page's first session read", () => {
    for (const reauthenticating of [true, false]) {
      expect(
        signInEmailField({ reauthenticating, pageSession: undefined })
      ).toEqual({ kind: "waiting" });
    }
  });

  test("locks the app's reauthentication to the account the app named", () => {
    const other = { id: "bob", email: testEmailAddress("bob") };
    for (const pageSession of [
      undefined,
      { user: undefined },
      { user: other },
    ]) {
      for (const reauthenticating of [true, false]) {
        expect(
          signInEmailField({
            reauthenticating,
            pageSession,
            appAccountEmail: user.email,
          })
        ).toEqual({ kind: "locked", email: user.email });
      }
    }
  });

  test("leaves the address free with no account to keep", () => {
    expect(
      signInEmailField({
        reauthenticating: true,
        pageSession: { user: undefined },
      })
    ).toEqual({ kind: "free" });
    expect(
      signInEmailField({ reauthenticating: false, pageSession: { user } })
    ).toEqual({ kind: "free" });
  });
});

describe("appAccountEmail", () => {
  const request = {
    codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    state: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    returnUri: "deskohub://auth/callback",
    reauthenticate: true,
    loginHint: testEmailAddress("ada"),
  };

  test("is the account an app reauthentication names", () => {
    expect(appAccountEmail(Option.some(request))).toBe(request.loginHint);
  });

  test("is absent without an app reauthentication naming one", () => {
    const { loginHint: _, ...withoutHint } = request;
    for (const nativeRequest of [
      Option.none(),
      Option.some(withoutHint),
      Option.some({ ...request, reauthenticate: false }),
    ]) {
      expect(appAccountEmail(nativeRequest)).toBeUndefined();
    }
  });
});

describe("completeWebMagicLink", () => {
  const linkReason = async (
    context: Parameters<typeof completeWebMagicLink>[1]
  ): Promise<string | undefined> => {
    const exit = await Effect.runPromiseExit(
      completeWebMagicLink("token", context, "en-US")
    );
    return Exit.isSuccess(exit)
      ? undefined
      : Option.getOrUndefined(Exit.findErrorOption(exit))?.reason;
  };

  test("refuses another account's link without a stored reauthentication", async () => {
    // Storage refused or the marker expired: the browser's own account
    // still decides.
    expect(
      await linkReason({ nativePending: false, storedUserId: Option.none() })
    ).toBe("account-switch");
    expect(signOuts).toBe(1);
  });

  test("refuses another account's link against the stored account", async () => {
    readSession = async () => ({ data: null, error: null });
    expect(
      await linkReason({
        nativePending: false,
        storedUserId: Option.some("ada"),
      })
    ).toBe("account-switch");
  });

  test("accepts the same account's link", async () => {
    linkAccount = "ada";
    expect(
      await linkReason({ nativePending: false, storedUserId: Option.none() })
    ).toBeUndefined();
    expect(signOuts).toBe(0);
  });

  test("signs a signed-out browser in", async () => {
    readSession = async () => ({ data: null, error: null });
    expect(
      await linkReason({ nativePending: false, storedUserId: Option.none() })
    ).toBeUndefined();
  });

  test("leaves the account check to the app for a native handoff", async () => {
    expect(
      await linkReason({ nativePending: true, storedUserId: Option.none() })
    ).toBeUndefined();
    expect(signOuts).toBe(0);
  });

  test("keeps the link and the session when the session can't be read first", async () => {
    const unreadable = async () => {
      throw new TypeError("Network request failed");
    };
    readSession = unreadable;
    expect(
      await linkReason({ nativePending: false, storedUserId: Option.none() })
    ).toBe("unavailable");
    // Verifying the link would have replaced the session.
    expect(readSession).toBe(unreadable);
    expect(signOuts).toBe(0);
  });

  test("keeps the browser's session when the server refuses another account", async () => {
    useStorage(true);
    await Effect.runPromise(
      prepareReauthenticationEmail({ kind: "account", userId: "ada" }, "/")
    );
    const exit = await Effect.runPromiseExit(
      completeWebMagicLink(
        "another-account",
        {
          nativePending: false,
          storedUserId: loadReauthenticatingUser(Date.now()),
        },
        "en-US"
      )
    );
    expect(Option.getOrUndefined(Exit.findErrorOption(exit))?.reason).toBe(
      "account-switch"
    );
    expect(signOuts).toBe(0);
    expect((await readSession()).data?.user.id).toBe("ada");
    expect(loadReauthenticatingUser(Date.now())).toEqual(Option.some("ada"));
    clearReauthenticatingUser();
  });
});

describe("prepareReauthenticationEmail", () => {
  const prepareReason = async (
    expectation: Parameters<typeof prepareReauthenticationEmail>[0]
  ) => {
    const exit = await Effect.runPromiseExit(
      prepareReauthenticationEmail(expectation, "/")
    );
    return Exit.isSuccess(exit)
      ? undefined
      : Option.getOrUndefined(Exit.findErrorOption(exit))?.reason;
  };

  test("sends an ordinary sign-in email as is", async () => {
    useStorage(false);
    expect(await prepareReason({ kind: "none" })).toBeUndefined();
  });

  test("stores the account before a reauthentication email", async () => {
    useStorage(true);
    expect(await prepareReason({ kind: "account", userId: "ada" })).toBe(
      undefined
    );
    expect(loadReauthenticatingUser(Date.now())).toEqual(Option.some("ada"));
  });

  test("keeps the screen the reauthentication returns to", async () => {
    useStorage(true);
    await Effect.runPromise(
      prepareReauthenticationEmail(
        { kind: "account", userId: "ada" },
        "/account/passkeys"
      )
    );
    expect(loadReauthentication(Date.now())).toEqual(
      Option.some({
        userId: "ada",
        returnPath: Option.some("/account/passkeys"),
        purpose: undefined,
      })
    );
    clearReauthenticatingUser();
  });

  test("stops the email when the account can't be stored or recovered", async () => {
    useStorage(false);
    expect(await prepareReason({ kind: "account", userId: "ada" })).toBe(
      "reauthentication-unavailable"
    );
    expect(await prepareReason({ kind: "unrecoverable" })).toBe(
      "reauthentication-unavailable"
    );
  });

  test("its link refuses another account after the session is gone", async () => {
    useStorage(true);
    await Effect.runPromise(
      prepareReauthenticationEmail({ kind: "account", userId: "ada" }, "/")
    );
    // Ada's session expired before Bob's link was opened.
    readSession = async () => ({ data: null, error: null });
    const exit = await Effect.runPromiseExit(
      completeWebMagicLink(
        "token",
        {
          nativePending: false,
          storedUserId: loadReauthenticatingUser(Date.now()),
        },
        "en-US"
      )
    );
    expect(Option.getOrUndefined(Exit.findErrorOption(exit))?.reason).toBe(
      "account-switch"
    );
    expect(signOuts).toBe(1);
    clearReauthenticatingUser();
  });
});

describe("the stored reauthentication outlives failed attempts", () => {
  const reasonOfExit = (
    exit: Exit.Exit<unknown, { readonly reason: string }>
  ) =>
    Exit.isSuccess(exit)
      ? undefined
      : Option.getOrUndefined(Exit.findErrorOption(exit))?.reason;

  const openLink = (token: string) =>
    Effect.runPromiseExit(
      completeWebMagicLink(
        token,
        {
          nativePending: false,
          storedUserId: loadReauthenticatingUser(Date.now()),
        },
        "en-US"
      )
    );

  test("a used link, then the other account's valid link", async () => {
    useStorage(true);
    await Effect.runPromise(
      prepareReauthenticationEmail({ kind: "account", userId: "ada" }, "/")
    );
    readSession = async () => ({ data: null, error: null });

    expect(reasonOfExit(await openLink("used"))).toBe("link-rejected");
    expect(reasonOfExit(await openLink("valid"))).toBe("account-switch");
    // A refusal keeps it too, for the email's remaining links.
    readSession = async () => ({ data: null, error: null });
    expect(reasonOfExit(await openLink("valid"))).toBe("account-switch");
    expect(loadReauthenticatingUser(Date.now())).toEqual(Option.some("ada"));
  });

  test("a refused code, then the email's link", async () => {
    useStorage(true);
    await Effect.runPromise(
      prepareReauthenticationEmail({ kind: "account", userId: "ada" }, "/")
    );
    const codeExit = await Effect.runPromiseExit(
      completeWebCodeSignIn(
        testEmailAddress("bob"),
        "123456",
        { kind: "account", userId: "ada" },
        "en-US"
      )
    );
    expect(reasonOfExit(codeExit)).toBe("account-switch");
    readSession = async () => ({ data: null, error: null });
    expect(reasonOfExit(await openLink("valid"))).toBe("account-switch");
  });

  test("a confirmed sign-in ends the reauthentication", async () => {
    useStorage(true);
    linkAccount = "ada";
    await Effect.runPromise(
      prepareReauthenticationEmail({ kind: "account", userId: "ada" }, "/")
    );
    expect(reasonOfExit(await openLink("valid"))).toBeUndefined();
    expect(loadReauthenticatingUser(Date.now())).toEqual(Option.none());
  });
});

describe("completeWebPasskeySignIn", () => {
  const reasonOfPasskey = async (
    expectation: Parameters<typeof completeWebPasskeySignIn>[0]
  ) => {
    const exit = await Effect.runPromiseExit(
      completeWebPasskeySignIn(expectation, Option.none())
    );
    return Exit.isSuccess(exit)
      ? undefined
      : Option.getOrUndefined(Exit.findErrorOption(exit))?.reason;
  };

  test("finishes an ordinary passkey sign-in as any account", async () => {
    readSession = async () => sessionOf("bob");
    expect(await reasonOfPasskey({ kind: "none" })).toBeUndefined();
    expect(signOuts).toBe(0);
  });

  test("refuses a reauthentication's passkey for another account", async () => {
    useStorage(true);
    await Effect.runPromise(
      prepareReauthenticationEmail({ kind: "account", userId: "ada" }, "/")
    );
    readSession = async () => sessionOf("bob");
    expect(await reasonOfPasskey({ kind: "account", userId: "ada" })).toBe(
      "account-switch"
    );
    expect(signOuts).toBe(1);
    // The email's links are still checked against the stored account.
    expect(loadReauthenticatingUser(Date.now())).toEqual(Option.some("ada"));
    clearReauthenticatingUser();
  });

  test("refuses a passkey when the reauthentication's account is unknown", async () => {
    expect(await reasonOfPasskey({ kind: "unrecoverable" })).toBe(
      "reauthentication-unconfirmed"
    );
    expect(signOuts).toBe(1);
  });

  test("ends a reauthentication its passkey confirms", async () => {
    useStorage(true);
    await Effect.runPromise(
      prepareReauthenticationEmail({ kind: "account", userId: "ada" }, "/")
    );
    expect(
      await reasonOfPasskey({ kind: "account", userId: "ada" })
    ).toBeUndefined();
    expect(signOuts).toBe(0);
    expect(loadReauthenticatingUser(Date.now())).toEqual(Option.none());
  });
  test("a confirmed reauthentication for a purpose lets its screen continue once", async () => {
    useStorage(true);
    saveReauthenticatingUser(
      {
        userId: "ada",
        returnPath: "/account/danger",
        purpose: "delete-account",
      },
      Date.now()
    );
    // The sign-in page stores the account again before its email.
    await Effect.runPromise(
      prepareReauthenticationEmail(
        { kind: "account", userId: "ada" },
        "/account/danger"
      )
    );
    expect(
      await reasonOfPasskey({ kind: "account", userId: "ada" })
    ).toBeUndefined();
    const take = () =>
      takeCompletedReauthentication(
        { userId: "ada", purpose: "delete-account" },
        Date.now()
      );
    expect(take()).toBe(true);
    expect(take()).toBe(false);
  });
});

describe("prepareNativeHandoffEmail", () => {
  const request = {
    codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    state: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    returnUri: "deskohub://auth/callback",
    reauthenticate: true,
  };
  const reasonOfPrepare = async (
    input: Parameters<typeof prepareNativeHandoffEmail>[0]
  ) => {
    const exit = await Effect.runPromiseExit(prepareNativeHandoffEmail(input));
    return Exit.isSuccess(exit)
      ? undefined
      : Option.getOrUndefined(Exit.findErrorOption(exit))?.reason;
  };

  test("sends while the app's request is live, or without one", async () => {
    expect(
      await reasonOfPrepare({
        openedByApp: true,
        currentRequest: Option.some(request),
      })
    ).toBeUndefined();
    expect(
      await reasonOfPrepare({
        openedByApp: false,
        currentRequest: Option.none(),
      })
    ).toBeUndefined();
  });

  test("stops a late email once the app's request expired", async () => {
    expect(
      await reasonOfPrepare({
        openedByApp: true,
        currentRequest: Option.none(),
      })
    ).toBe("native-request-expired");
  });
});

describe("finishSignIn", () => {
  const request = {
    codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
    state: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
    returnUri: "deskohub://auth/callback",
    reauthenticate: false,
  };

  test("tells the app a continued session signed in with the continue method", async () => {
    const destination = await Effect.runPromise(
      finishSignIn(Option.some(request), "continue")
    );

    expect(mintedFor).toEqual([request.returnUri]);
    expect(destination.kind).toBe("app");
    const url = new URL(destination.kind === "app" ? destination.url : "");
    expect(url.searchParams.get("method")).toBe("continue");
    expect(url.searchParams.get("code")).toBe("handoff");
  });

  test("records a sign-in the browser finished itself, without minting", async () => {
    const captured: Array<unknown> = [];
    const capture = spyOn(analytics, "capture").mockImplementation((event) => {
      captured.push(event);
    });
    try {
      const destination = await Effect.runPromise(
        finishSignIn(Option.none(), "code")
      );

      expect(destination).toEqual({ kind: "web" });
      expect(mintedFor).toEqual([]);
      expect(captured).toEqual([
        {
          name: "sign-in completed",
          properties: { method: "code" },
          awaitsAccount: true,
        },
      ]);
    } finally {
      capture.mockRestore();
    }
  });
});

describe("the app's locale", () => {
  test("the code and link requests name it", async () => {
    await Effect.runPromise(
      completeWebCodeSignIn(
        testEmailAddress("ada"),
        "123456",
        { kind: "none" },
        "cs-CZ"
      )
    );
    await Effect.runPromise(
      completeWebMagicLink(
        "token",
        { nativePending: true, storedUserId: Option.none() },
        "en-US"
      )
    );

    expect(namedLocales).toEqual(["cs-CZ", "en-US"]);
  });
});

describe("sendSignInEmail", () => {
  const email = testEmailAddress("ada");
  const now = Date.UTC(2026, 10, 15, 20, 0, 0);
  const nextAt = "2026-11-15T20:41:07.123Z";
  const send = () =>
    TestClock.setTime(now).pipe(
      Effect.andThen(sendSignInEmail(email, "en-US")),
      Effect.provide(TestClock.layer()),
      Effect.runPromise
    );
  /** The parts of a sent email the page reads, the instant as epoch ms. */
  const sent = async () => {
    const result = await send();
    return {
      ...result,
      nextSignInEmailAt: Option.map(
        result.nextSignInEmailAt,
        DateTime.toEpochMillis
      ),
    };
  };
  const refusal = async () => {
    const exit = await Effect.runPromiseExit(sendSignInEmail(email, "en-US"));
    const failure = Option.getOrUndefined(Exit.findErrorOption(exit));
    return {
      reason: failure?.reason,
      nextSignInEmailAt:
        failure?.nextSignInEmailAt === undefined
          ? undefined
          : DateTime.toEpochMillis(failure.nextSignInEmailAt),
    };
  };

  test("reports a code and the server's next send when it issued one", async () => {
    emailSent = { status: true, signInCode: true, nextSignInEmailAt: nextAt };
    expect(await sent()).toEqual({
      email,
      signInCode: true,
      sentAt: now,
      nextSignInEmailAt: Option.some(Date.parse(nextAt)),
      signInAttempt: Option.none(),
    });
  });

  test("stamps the send when the server answers, not when it was asked", async () => {
    const answer = Promise.withResolvers<void>();
    const requested = Promise.withResolvers<void>();
    emailAnswerHeld = answer.promise;
    emailRequested = requested.resolve;
    const result = await Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const sending = yield* Effect.forkChild(sendSignInEmail(email, "en-US"));
      yield* Effect.promise(() => requested.promise);
      yield* TestClock.adjust("5 seconds");
      answer.resolve();
      return yield* Fiber.join(sending);
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);
    expect(result.sentAt).toBe(now + 5000);
  });

  test("tolerates an answer without the server's next send", async () => {
    expect(await sent()).toEqual({
      email,
      signInCode: true,
      sentAt: now,
      nextSignInEmailAt: Option.none(),
      signInAttempt: Option.none(),
    });
  });

  test("ignores an invalid next send", async () => {
    // An out-of-range ISO string is no case here: Better Auth's client rolls
    // it over into a valid Date before the page sees it.
    for (const nextSignInEmailAt of ["soon", 60, null]) {
      emailSent = { status: true, signInCode: true, nextSignInEmailAt };
      expect((await sent()).nextSignInEmailAt).toEqual(Option.none());
    }
  });

  test("reports a link-only email when the server issued no code", async () => {
    emailSent = { status: true, signInCode: false };
    expect(await sent()).toEqual({
      email,
      signInCode: false,
      sentAt: now,
      nextSignInEmailAt: Option.none(),
      signInAttempt: Option.none(),
    });
  });

  test("treats an answer without the decision as link-only", async () => {
    emailSent = { status: true };
    expect((await send()).signInCode).toBe(false);
    emailSent = null;
    expect(await sent()).toEqual({
      email,
      signInCode: false,
      sentAt: now,
      nextSignInEmailAt: Option.none(),
      signInAttempt: Option.none(),
    });
  });

  test("reports the email's sign-in attempt, and none without a usable one", async () => {
    const attempt = "a".repeat(43);
    emailSent = { status: true, signInCode: true, signInAttempt: attempt };
    expect((await send()).signInAttempt).toEqual(Option.some(attempt));
    for (const signInAttempt of ["", 42, null]) {
      emailSent = { status: true, signInCode: true, signInAttempt };
      expect((await send()).signInAttempt).toEqual(Option.none());
    }
  });

  test("takes only a literal yes as a code", async () => {
    emailSent = { status: true, signInCode: "true" };
    expect((await send()).signInCode).toBe(false);
  });

  test("keeps the server's next send from an address-limit refusal", async () => {
    emailRefused = {
      status: 429,
      code: "SIGN_IN_EMAIL_LIMIT_REACHED",
      message: "limit",
      nextSignInEmailAt: nextAt,
    };
    expect(await refusal()).toEqual({
      reason: "address-limit",
      nextSignInEmailAt: Date.parse(nextAt),
    });
  });

  test("leaves the instant out of an address-limit refusal without a valid one", async () => {
    for (const answer of [
      { status: 429, code: "SIGN_IN_EMAIL_LIMIT_REACHED" },
      {
        status: 429,
        code: "SIGN_IN_EMAIL_LIMIT_REACHED",
        nextSignInEmailAt: "soon",
      },
    ]) {
      emailRefused = answer;
      expect(await refusal()).toEqual({
        reason: "address-limit",
        nextSignInEmailAt: undefined,
      });
    }
  });

  test("leaves the instant out of other refusals", async () => {
    for (const [answer, reason] of [
      [{ status: 429, nextSignInEmailAt: nextAt }, "rate-limited"],
      [
        { status: 403, code: "BOT_DETECTED", nextSignInEmailAt: nextAt },
        "automated",
      ],
      [{ status: 400, code: "INVALID_EMAIL" }, "failed"],
    ] as const) {
      emailRefused = answer;
      expect(await refusal()).toEqual({
        reason,
        nextSignInEmailAt: undefined,
      });
    }
  });
});

describe("isSignInAttemptCompleted", () => {
  const attempts = ["a".repeat(43), "b".repeat(43)];
  const ask = () => Effect.runPromiseExit(isSignInAttemptCompleted(attempts));

  test("asks about every attempt and takes a clear yes", async () => {
    statusAnswer = { data: { completed: true }, error: null };
    expect(await ask()).toEqual(Exit.succeed(true));
    expect(statusAsked).toEqual([{ attempts }]);
  });

  test("takes anything but a clear yes as not yet", async () => {
    for (const data of [{ completed: false }, { completed: "true" }, null]) {
      statusAnswer = { data, error: null };
      expect(await ask()).toEqual(Exit.succeed(false));
    }
  });

  test("fails on a refused answer, which the page ignores", async () => {
    statusAnswer = { data: null, error: { status: 429 } };
    expect(Exit.isFailure(await ask())).toBe(true);
  });
});
