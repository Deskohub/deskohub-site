import { Effect } from "effect";
import { useSyncExternalStore } from "react";

/** What a session read says: whose session the browser holds, if any. */
export type BrowserSession = {
  readonly user: { readonly id: string };
  readonly session: { readonly id: string };
} | null;

/**
 * Whose session does the browser hold? Open while a reauthentication has
 * signed the browser in and no read says to which account. Until it is
 * answered `useAuthSession` confirms no session, so no account opens, and the
 * sign-in pages show `RefusedSessionStep`, which can answer it.
 */
export interface SessionQuestion {
  readonly answer: (session: BrowserSession) => void;
}

let question: SessionQuestion | null = null;
const listeners = new Set<() => void>();
const setQuestion = (next: SessionQuestion | null) => {
  question = next;
  for (const listener of listeners) listener();
};

/**
 * Asks until the page has an answer, and keeps the question open until `use`
 * has dealt with it, so nothing opens in between.
 */
export const askWhoseSession = <A, E, R>(
  use: (session: BrowserSession) => Effect.Effect<A, E, R>
): Effect.Effect<A, E, R> =>
  Effect.callback<BrowserSession>((resume) => {
    setQuestion({ answer: (session) => resume(Effect.succeed(session)) });
  }).pipe(
    Effect.flatMap(use),
    Effect.ensuring(Effect.sync(() => setQuestion(null)))
  );

export const openSessionQuestion = (): SessionQuestion | null => question;

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

export const useSessionQuestion = (): SessionQuestion | null =>
  useSyncExternalStore(subscribe, openSessionQuestion, () => null);
