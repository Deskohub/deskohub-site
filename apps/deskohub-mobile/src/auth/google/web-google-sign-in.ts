import { Effect, Option } from "effect";
import type { AppLocale } from "../../i18n/app-locale";
import { authClient } from "../auth-client.web";
import { WebSignInFailure } from "../web-sign-in-failure";
import { googleAuthorizationUrl } from "./google-sign-in";
import { saveGoogleSignInAttempt } from "./google-sign-in-attempt";

const googleFailed = () =>
  new WebSignInFailure({ operation: "google", reason: "google-failed" });

/**
 * Asks Better Auth for Google's authorization URL, with this page as the way
 * back on success and on failure. It refuses any URL that isn't Google's.
 */
const requestGoogleAuthorization = (locale: AppLocale) => {
  // Google returns outside the Android App Link scope. The locale also
  // gives Better Auth the language to save on a new account.
  const callback = `/${locale}/auth/app-google-return`;
  return Effect.tryPromise({
    try: (signal) =>
      authClient.signIn.social({
        provider: "google",
        callbackURL: callback,
        errorCallbackURL: callback,
        // The page checks the URL before it leaves for it.
        disableRedirect: true,
        fetchOptions: { signal },
      }),
    catch: () =>
      new WebSignInFailure({ operation: "google", reason: "unavailable" }),
  }).pipe(
    Effect.flatMap(({ data, error }) =>
      error === null
        ? Effect.succeed(data)
        : Effect.fail(WebSignInFailure.fromAnswer("google")(error))
    ),
    Effect.flatMap((data) =>
      Option.match(googleAuthorizationUrl(data?.url), {
        onNone: () => Effect.fail(googleFailed()),
        onSome: Effect.succeed,
      })
    ),
    Effect.withSpan("WebGoogleSignIn.requestAuthorization")
  );
};

/**
 * Leaves for Google. The page records the attempt first, so it acts on
 * Google's return only in this tab; storage that refuses it stops the
 * sign-in here. It succeeds once the browser is on its way: the page stays
 * busy until it is gone, or until the browser restores it from its history
 * (`useRestoredPage`).
 */
export const startWebGoogleSignIn = (attempt: {
  readonly locale: AppLocale;
  readonly returnPath: string;
  readonly nativeState: string | undefined;
}) =>
  requestGoogleAuthorization(attempt.locale).pipe(
    Effect.flatMap((url) =>
      Effect.sync(() =>
        saveGoogleSignInAttempt({
          returnPath: attempt.returnPath,
          startedAt: Date.now(),
          ...(attempt.nativeState === undefined
            ? {}
            : { nativeState: attempt.nativeState }),
        })
      ).pipe(
        Effect.filterOrFail((saved) => saved, googleFailed),
        Effect.andThen(Effect.sync(() => globalThis.location.assign(url)))
      )
    ),
    Effect.withSpan("WebGoogleSignIn.start")
  );
