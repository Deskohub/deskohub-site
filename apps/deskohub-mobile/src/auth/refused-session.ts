import { Option } from "effect";
import { useSyncExternalStore } from "react";

/**
 * The browser session of an account a reauthentication refused, by its
 * session id (`unreadSession` when it couldn't be read). The session is a
 * cookie only the server can end, so a refusal is recorded before its
 * sign-out, and in `localStorage`, so that a reload after a failed sign-out
 * still doesn't open that account. The record goes once a session read finds
 * the browser signed out, or a sign-in here is confirmed. Native keeps its
 * own session apart from a refused one and records nothing.
 */
const storageKey = "deskohub.refused-session";

const readStored = Option.liftThrowable(() =>
  globalThis.localStorage.getItem(storageKey)
);
const writeStored = Option.liftThrowable((sessionId: string) =>
  globalThis.localStorage.setItem(storageKey, sessionId)
);
const removeStored = Option.liftThrowable(() =>
  globalThis.localStorage.removeItem(storageKey)
);

/** The refusal this page recorded while storage refused it. */
let unsaved: string | null = null;
const listeners = new Set<() => void>();
const notify = () => {
  for (const listener of listeners) listener();
};

/** The refused session's id, or `null` when there is none. */
export const refusedSession = (): string | null =>
  unsaved ?? Option.getOrNull(readStored());

export const refuseSession = (sessionId: string): void => {
  unsaved = Option.isSome(writeStored(sessionId)) ? null : sessionId;
  notify();
};

export const forgetRefusedSession = (): void => {
  if (refusedSession() === null) return;
  unsaved = null;
  removeStored();
  notify();
};

const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

/** {@link refusedSession}, re-rendering when this page changes it. */
export const useRefusedSession = (): string | null =>
  useSyncExternalStore(subscribe, refusedSession, () => null);
