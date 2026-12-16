import { Option, Schema } from "effect";
import type { GoogleReturn } from "./google-sign-in";

/**
 * The Google sign-in this browser started, kept in `localStorage` while the
 * browser is at Google. Google's way back is an ordinary address anyone can
 * link to, so the page acts on a return only when this browser started the
 * attempt, recently, for the same app request: never on a crafted link.
 * `localStorage`, not the tab's `sessionStorage`: the app claims `/app/`
 * links, so the way back can reach the app, which then opens the page again
 * in a new tab of the same browser (`resumeGoogleSignIn`). Storage that is
 * missing or refuses access reads as no attempt, and the attempt is not
 * started.
 */
export interface GoogleSignInAttempt {
  /** Where a web sign-in returns to once it is done. */
  readonly returnPath: string;
  /** The state of the app's request this attempt hands off to, if any. */
  readonly nativeState?: string;
  readonly startedAt: number;
}

/** Google's consent screen gives up well within this. */
export const googleSignInAttemptTtlMs = 10 * 60 * 1000;

const storageKey = "deskohub.google-sign-in";

const storedAttempt = Schema.fromJsonString(
  Schema.Struct({
    returnPath: Schema.String,
    nativeState: Schema.optionalKey(Schema.String),
    startedAt: Schema.Finite,
  })
);
const decodeAttempt = Schema.decodeUnknownOption(storedAttempt);

const read = Option.liftThrowable(() =>
  globalThis.localStorage.getItem(storageKey)
);
const write = Option.liftThrowable((value: string) =>
  globalThis.localStorage.setItem(storageKey, value)
);
const remove = Option.liftThrowable(() =>
  globalThis.localStorage.removeItem(storageKey)
);

/** Records the attempt; `false` when storage refused it. */
export const saveGoogleSignInAttempt = (
  attempt: GoogleSignInAttempt
): boolean => Option.isSome(write(JSON.stringify(attempt)));

/** Forgets the attempt, so its return can't be used twice. */
export const clearGoogleSignInAttempt = (): void => {
  remove();
};

/** What a page does with Google's return. */
export type TakenGoogleReturn = GoogleReturn & {
  readonly returnPath: string;
};

/**
 * Takes the stored attempt for a Google return to this page, once. It
 * counts only while it is fresh and hands off to the same app request the
 * page has now (or, on the web, to none).
 */
export const takeGoogleReturn = (
  googleReturn: GoogleReturn,
  nativeState: string | undefined,
  now: number
): Option.Option<TakenGoogleReturn> => {
  const attempt = read().pipe(Option.flatMap(decodeAttempt));
  clearGoogleSignInAttempt();
  return attempt.pipe(
    Option.filter(
      (found) =>
        now >= found.startedAt &&
        now - found.startedAt < googleSignInAttemptTtlMs &&
        found.nativeState === nativeState
    ),
    Option.map(({ returnPath }) => ({ ...googleReturn, returnPath }))
  );
};
