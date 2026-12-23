import { Clock, type DateTime, Effect, Match, Option, Schedule } from "effect";
import { type SignInMethod, trackSignInCompleted } from "../analytics/events";
import type { AppLocale } from "../i18n/app-locale";
import { webCallbackPath, withSignInMethod } from "./auth-callback";
import { authClient } from "./auth-client.web";
import { type AuthUser, namesSession } from "./auth-session-state";
import type { NativeHandoffRequest } from "./native-handoff-request";
import { refuseSession } from "./refused-session";
import { withSessionWriteLock } from "./session-write-lock";
import { signInLocaleHeaders } from "./sign-in-locale";
import { signOutOf } from "./sign-out-request";
import { type SignedInAs, signedInAs } from "./signed-in-as";
import {
  completeReauthentication,
  loadReauthentication,
  saveReauthenticatingUser,
} from "./web-reauthentication-store";
import {
  decodeNextSignInEmailAt,
  type WebSignInErrorAnswer,
  WebSignInFailure,
  type WebSignInOperation,
} from "./web-sign-in-failure";

/**
 * The web bundle's sign-in steps. They run in the browser, so BotID covers
 * the email send and the sign-in code, and the session is the site's own
 * cookie. `mintNativeHandoff` hands that session to the native app that
 * opened `/app/sign-in?native=1`.
 */

interface ClientResult<A> {
  readonly data: A | null;
  readonly error: WebSignInErrorAnswer | null;
}

const call = <A>(
  operation: WebSignInOperation,
  request: (signal: AbortSignal) => Promise<ClientResult<A>>
): Effect.Effect<A | null, WebSignInFailure> =>
  Effect.tryPromise({
    try: request,
    catch: () => new WebSignInFailure({ operation, reason: "unavailable" }),
  }).pipe(
    Effect.flatMap(({ data, error }) =>
      error === null
        ? Effect.succeed(data)
        : Effect.fail(WebSignInFailure.fromAnswer(operation)(error))
    )
  );

/** A sent sign-in email, and whether it carries a sign-in code. */
export interface SentSignInEmail {
  readonly email: string;
  readonly signInCode: boolean;
  /** Epoch ms when this send succeeded (Effect Clock), the start of the UI resend cooldown. */
  readonly sentAt: number;
  /** When the server next accepts a sign-in email for this address; none when the server sent none or an invalid one (older server, codes off). */
  readonly nextSignInEmailAt: Option.Option<DateTime.Utc>;
  /** The secret the page asks the sign-in status with; none from an older server. */
  readonly signInAttempt: Option.Option<string>;
}

const decodeSignInAttempt = (value: unknown): Option.Option<string> =>
  typeof value === "string" && value !== ""
    ? Option.some(value)
    : Option.none();

/**
 * Sends the sign-in email. The relative `/app/auth/callback` (and no other
 * callback) makes the server send the App Link with the bare token. The
 * server answers whether the email also carries a sign-in code; anything but
 * a clear yes means the link alone. It also names when it next accepts an
 * email for the address; an answer without a valid instant leaves only the
 * page's own cooldown. An email for the app callback comes with its sign-in
 * attempt.
 */
export const sendSignInEmail = (email: string, locale: AppLocale) =>
  Effect.zipWith(
    call<{
      readonly status: boolean;
      readonly signInCode?: unknown;
      readonly nextSignInEmailAt?: unknown;
      readonly signInAttempt?: unknown;
    }>("send-email", (signal) =>
      authClient.signIn.magicLink({
        email,
        callbackURL: webCallbackPath,
        metadata: { locale },
        fetchOptions: { signal },
      })
    ),
    Clock.currentTimeMillis,
    (data, sentAt): SentSignInEmail => ({
      email,
      signInCode: data?.signInCode === true,
      sentAt,
      nextSignInEmailAt: decodeNextSignInEmailAt(data?.nextSignInEmailAt),
      signInAttempt: decodeSignInAttempt(data?.signInAttempt),
    })
  ).pipe(Effect.withSpan("WebSignIn.sendSignInEmail"));

/**
 * Whether any of these sign-in attempts signed in elsewhere, such as in the
 * app through the email's link. Anything but a clear yes means not yet.
 */
export const isSignInAttemptCompleted = (attempts: readonly string[]) =>
  call<{ readonly completed?: unknown }>("sign-in-status", (signal) =>
    authClient.$fetch("/sign-in-attempt/status", {
      method: "POST",
      body: { attempts },
      signal,
    })
  ).pipe(
    Effect.map((data) => data?.completed === true),
    Effect.withSpan("WebSignIn.isSignInAttemptCompleted")
  );

/**
 * Signs in with the email's code. The request names the app's locale, which
 * an account it creates takes as its language. It waits for a sign-out in
 * flight, whose answer would otherwise expire the new session's cookie.
 * Succeeds with whom the answer names.
 */
export const verifySignInCode = (
  email: string,
  code: string,
  locale: AppLocale
) =>
  withSessionWriteLock(
    call("verify-code", (signal) =>
      authClient.signIn.emailOtp({
        email,
        otp: code,
        fetchOptions: { signal, headers: signInLocaleHeaders(locale) },
      })
    )
  ).pipe(Effect.map(signedInAs), Effect.withSpan("WebSignIn.verifySignInCode"));

/**
 * Claims a magic-link token without a callback, for a JSON answer. The
 * request names the app's locale, and waits for a sign-out in flight, as
 * the sign-in code does. Succeeds with whom the answer names.
 */
export const verifyMagicLinkToken = (token: string, locale: AppLocale) =>
  withSessionWriteLock(
    call("verify-link", (signal) =>
      authClient.magicLink.verify({
        query: { token },
        fetchOptions: { signal, headers: signInLocaleHeaders(locale) },
      })
    )
  ).pipe(
    Effect.map(signedInAs),
    Effect.withSpan("WebSignIn.verifyMagicLinkToken")
  );

/**
 * Mints a handoff code for the native request under the browser session and
 * returns the URL that opens the app with it. Call it only after a customer
 * action: a completed sign-in or the "Continue as" button.
 */
export const mintNativeHandoff = (request: NativeHandoffRequest) =>
  call<{ readonly url?: unknown }>("mint-handoff", (signal) =>
    authClient.$fetch("/native-handoff/mint", {
      method: "POST",
      body: {
        code_challenge: request.codeChallenge,
        code_challenge_method: "S256",
        state: request.state,
        return_uri: request.returnUri,
      },
      signal,
    })
  ).pipe(
    Effect.flatMap((data) =>
      typeof data?.url === "string" &&
      data.url.startsWith(`${request.returnUri}?`)
        ? Effect.succeed(data.url)
        : Effect.fail(
            new WebSignInFailure({
              operation: "mint-handoff",
              reason: "failed",
            })
          )
    ),
    Effect.withSpan("WebSignIn.mintNativeHandoff")
  );

/** Where a finished sign-in goes: back into the app, or a web route. */
export type SignInDestination =
  | { readonly kind: "app"; readonly url: string }
  | { readonly kind: "web" };

/**
 * Finishes a sign-in on this page. For a native request it mints the handoff
 * and names `method` on it, so the app records the completion; `continue`
 * means the page continued its existing session. Without a native request
 * the browser itself completed the sign-in and records it here.
 */
export const finishSignIn = (
  request: Option.Option<NativeHandoffRequest>,
  method: SignInMethod
) =>
  Option.match(request, {
    onNone: () =>
      Effect.sync((): SignInDestination => {
        trackSignInCompleted(method);
        return { kind: "web" };
      }),
    onSome: (found) =>
      mintNativeHandoff(found).pipe(
        Effect.map(
          (url): SignInDestination => ({
            kind: "app",
            url: withSignInMethod(url, method),
          })
        )
      ),
  });

/**
 * Which account a sign-in on this page must come back as. An ordinary
 * sign-in has no expectation; a reauthentication expects the account it
 * started from, and fails closed when that account can't be recovered.
 */
export type WebAccountExpectation =
  | { readonly kind: "none" }
  | { readonly kind: "account"; readonly userId: string }
  | { readonly kind: "unrecoverable" };

export const reauthenticationExpectation = ({
  reauthenticating,
  sessionUserId,
  storedUserId,
}: {
  readonly reauthenticating: boolean;
  /** The account this page's browser session had before signing in again. */
  readonly sessionUserId: string | undefined;
  readonly storedUserId: Option.Option<string>;
}): WebAccountExpectation => {
  if (!reauthenticating) return { kind: "none" };
  const userId = sessionUserId ?? Option.getOrUndefined(storedUserId);
  return userId === undefined
    ? { kind: "unrecoverable" }
    : { kind: "account", userId };
};

/**
 * The sign-in page's email field. A web reauthentication's email goes only to
 * the account this page's browser session had when the page first read it:
 * a code or link for any other address would sign in to that account and
 * replace the browser's session cookie, which the page can't restore. Until
 * that first read nothing is sent, so an address entered early can't slip
 * past the lock. Without a session there is nothing to keep, and the account
 * check still refuses a switch. An app's reauthentication goes only to the
 * account the app named, whatever the browser's session.
 */
export type SignInEmailField =
  | { readonly kind: "waiting" }
  | { readonly kind: "locked"; readonly email: string }
  | { readonly kind: "free" };

export const signInEmailField = ({
  reauthenticating,
  pageSession,
  appAccountEmail,
}: {
  readonly reauthenticating: boolean;
  readonly pageSession: { readonly user: AuthUser | undefined } | undefined;
  /** The account an app's reauthentication named (see {@link appAccountEmail}). */
  readonly appAccountEmail?: string | undefined;
}): SignInEmailField => {
  if (appAccountEmail !== undefined) {
    return { kind: "locked", email: appAccountEmail };
  }
  if (pageSession === undefined) return { kind: "waiting" };
  return reauthenticating && pageSession.user !== undefined
    ? { kind: "locked", email: pageSession.user.email }
    : { kind: "free" };
};

/**
 * The account the app asked to sign in again as. The app refuses any other
 * account's session when it comes back, so the page sends the code only to
 * this one; an older app that names none leaves the address free.
 */
export const appAccountEmail = (
  nativeRequest: Option.Option<NativeHandoffRequest>
): string | undefined =>
  Option.getOrUndefined(
    Option.flatMapNullishOr(
      Option.filter(nativeRequest, (request) => request.reauthenticate),
      (request) => request.loginHint
    )
  );

/** The browser's session, or `null` when it is signed out. */
const readWebSession = call("confirm-account", (signal) =>
  authClient.getSession({ fetchOptions: { signal } })
).pipe(
  Effect.filterOrFail(
    (answer) => answer === null || namesSession(answer),
    () =>
      new WebSignInFailure({
        operation: "confirm-account",
        reason: "unavailable",
      })
  )
);

/**
 * Has the page read its own session again and waits until it has settled, for
 * a few seconds at most. Better Auth starts a read of its own shortly after a
 * sign-in, which cancels this one and settles in its place. The read decides
 * nothing; the screen that opens next only finds the new session with it.
 */
const refreshPageSession = Effect.callback<void>((resume) => {
  const page = authClient.$store.atoms.session;
  if (page === undefined) return resume(Effect.void);
  const stopListening = page.listen(({ isRefetching }) => {
    if (isRefetching) return;
    stopListening();
    resume(Effect.void);
  });
  void page.get().refetch();
  return Effect.sync(stopListening);
}).pipe(Effect.timeoutOption("5 seconds"), Effect.asVoid);

const notConfirmed = (
  reason: "account-switch" | "reauthentication-unconfirmed",
  signedOut: boolean
) =>
  Effect.fail(
    new WebSignInFailure({ operation: "confirm-account", reason, signedOut })
  );

/**
 * Signs out a session nobody can tell is the right one. It may well be, so
 * when the sign-out fails the session isn't recorded as refused.
 */
const refuseUnknownAccount = Effect.isSuccess(signOutOf(authClient)).pipe(
  Effect.flatMap((signedOut) =>
    notConfirmed("reauthentication-unconfirmed", signedOut)
  )
);

/** Signs the browser out of a refused account, once more after a failure. */
export const endRefusedSession = signOutOf(authClient).pipe(
  Effect.retry({ times: 1, schedule: Schedule.spaced("1 second") })
);

/**
 * A code's answer names the account but not its session, which only a read
 * can tell. It is needed once the sign-out failed.
 */
const recordUnnamedSession = (userId: string) =>
  readWebSession.pipe(
    Effect.tap((current) =>
      Effect.sync(() => {
        if (current?.user.id === userId) refuseSession(current.session.id);
      })
    ),
    Effect.ignore
  );

/**
 * Records another account's session as refused, then signs it out. When the
 * sign-out fails too, the record keeps it from opening, also after a reload.
 */
const refuseAnotherAccount = ({ user, session }: SignedInAs) =>
  Effect.gen(function* () {
    if (session !== undefined) refuseSession(session.id);
    const signedOut = yield* Effect.isSuccess(endRefusedSession);
    if (!signedOut) {
      if (session === undefined) yield* recordUnnamedSession(user.id);
      yield* refreshPageSession;
    }
    return yield* notConfirmed("account-switch", signedOut);
  });

/**
 * After a reauthentication's sign-in, the browser must be signed in to the
 * account it started from. The sign-in's own answer names the account, so
 * another one is refused and signed out at once, and the right one accepted,
 * whether or not the session can be read just then. Only an answer that names
 * nobody leaves it to a read. When that fails too, or the expected account
 * was never known, the browser is signed out, so the page never carries on as
 * someone else.
 */
export const confirmWebAccount = (
  expectation: WebAccountExpectation,
  answered: Option.Option<SignedInAs>
): Effect.Effect<void, WebSignInFailure> => {
  if (expectation.kind === "none") return Effect.void;
  if (expectation.kind === "unrecoverable") return refuseUnknownAccount;
  const named: Effect.Effect<SignedInAs | null> = Option.match(answered, {
    onNone: () => Effect.orElseSucceed(readWebSession, () => null),
    onSome: Effect.succeed,
  });
  return named.pipe(
    Effect.flatMap((current) => {
      if (current === null) return refuseUnknownAccount;
      return current.user.id === expectation.userId
        ? Effect.void
        : refuseAnotherAccount(current);
    }),
    Effect.withSpan("WebSignIn.confirmWebAccount")
  );
};

/**
 * Before a reauthentication's email goes out, stores the account it must
 * come back as and the screen it returns to, so the email's link can be
 * checked, and finish, in any tab. An account that can't be recovered or
 * stored stops the email.
 */
export const prepareReauthenticationEmail = (
  expectation: WebAccountExpectation,
  returnPath: string
) =>
  Match.value(expectation).pipe(
    Match.discriminatorsExhaustive("kind")({
      none: () => Effect.void,
      unrecoverable: () => Effect.fail(reauthenticationUnavailable()),
      account: ({ userId }) =>
        Effect.sync(() => {
          const now = Date.now();
          // The screen that asked keeps its purpose through the email.
          const purpose = loadReauthentication(now).pipe(
            Option.filter((stored) => stored.userId === userId),
            Option.flatMap((stored) => Option.fromNullishOr(stored.purpose)),
            Option.getOrUndefined
          );
          return saveReauthenticatingUser({ userId, returnPath, purpose }, now);
        }).pipe(
          Effect.filterOrFail(
            (saved) => saved,
            () => reauthenticationUnavailable()
          ),
          Effect.asVoid
        ),
    })
  );

/**
 * A page the app opened sends sign-in emails only while the app's request is
 * live (ten minutes from when the page took it). Its links then expire well
 * inside the app's guard on a reauthentication's account.
 */
export const prepareNativeHandoffEmail = ({
  openedByApp,
  currentRequest,
}: {
  readonly openedByApp: boolean;
  readonly currentRequest: Option.Option<NativeHandoffRequest>;
}) =>
  Effect.void.pipe(
    Effect.filterOrFail(
      () => !openedByApp || Option.isSome(currentRequest),
      () =>
        new WebSignInFailure({
          operation: "send-email",
          reason: "native-request-expired",
        })
    )
  );

const reauthenticationUnavailable = () =>
  new WebSignInFailure({
    operation: "send-email",
    reason: "reauthentication-unavailable",
  });

/**
 * The account a magic link opened in a browser must come back as. A pending
 * native request hands the session to the app, which checks the account
 * itself. Otherwise a stored reauthentication names the account: every
 * reauthentication email is sent only after it is stored, and it outlives the
 * link. Without one, a browser that is still signed in can only reach a link
 * through a reauthentication, so its current account is expected; a signed-out
 * browser without one holds no account to switch from. A session that can't
 * be read fails closed.
 */
export const magicLinkExpectation = ({
  nativePending,
  storedUserId,
}: {
  readonly nativePending: boolean;
  readonly storedUserId: Option.Option<string>;
}): Effect.Effect<WebAccountExpectation> => {
  if (nativePending) return Effect.succeed({ kind: "none" });
  return Option.match(storedUserId, {
    onSome: (userId) => Effect.succeed({ kind: "account", userId }),
    onNone: () =>
      readWebSession.pipe(
        Effect.map(
          (data): WebAccountExpectation =>
            data === null
              ? { kind: "none" }
              : { kind: "account", userId: data.user.id }
        ),
        Effect.orElseSucceed(
          (): WebAccountExpectation => ({ kind: "unrecoverable" })
        )
      ),
  });
};

/**
 * {@link confirmWebAccount} for a page that opens the next screen at once, so
 * its session is read first. The link's page waits for its session itself.
 */
const confirmBeforeOpening = (
  expectation: WebAccountExpectation,
  answered: Option.Option<SignedInAs>
) =>
  confirmWebAccount(expectation, answered).pipe(
    Effect.tap(() =>
      expectation.kind === "none" ? Effect.void : refreshPageSession
    )
  );

/**
 * The stored reauthentication is cleared only once a sign-in is confirmed as
 * its account. A refused or failed attempt keeps it, so the email's other
 * still-valid links are checked against it too.
 */
const clearOnceConfirmed = Effect.flatMap(Clock.currentTimeMillis, (now) =>
  Effect.sync(() => completeReauthentication(now))
);

/**
 * Signs the browser in with a magic link, refusing an account switch. The
 * server refuses another account's link while the browser is signed in
 * (`403 ACCOUNT_SWITCH_REFUSED`) and keeps its session, so that refusal
 * signs nothing out; a link that still signs in as another account is
 * signed out again by the account check.
 */
export const completeWebMagicLink = (
  token: string,
  context: Parameters<typeof magicLinkExpectation>[0],
  locale: AppLocale
) =>
  magicLinkExpectation(context).pipe(
    Effect.flatMap((expectation) =>
      verifyMagicLinkToken(token, locale).pipe(
        Effect.flatMap((answered) => confirmWebAccount(expectation, answered))
      )
    ),
    Effect.tap(() => clearOnceConfirmed),
    Effect.withSpan("WebSignIn.completeWebMagicLink")
  );

/**
 * Confirms the account a passkey just signed the browser in to, refusing an
 * account switch. The passkey ceremony has already signed in, so a refusal
 * signs the browser out again.
 */
export const completeWebPasskeySignIn = (
  expectation: WebAccountExpectation,
  answered: Option.Option<SignedInAs>
) =>
  confirmBeforeOpening(expectation, answered).pipe(
    Effect.tap(() => clearOnceConfirmed),
    Effect.withSpan("WebSignIn.completeWebPasskeySignIn")
  );

/** Signs the browser in with the email's code, refusing an account switch. */
export const completeWebCodeSignIn = (
  email: string,
  code: string,
  expectation: WebAccountExpectation,
  locale: AppLocale
) =>
  verifySignInCode(email, code, locale).pipe(
    Effect.flatMap((answered) => confirmBeforeOpening(expectation, answered)),
    Effect.tap(() => clearOnceConfirmed),
    Effect.withSpan("WebSignIn.completeWebCodeSignIn")
  );
