import { Option } from "effect";
import { useSyncExternalStore } from "react";
import { readWebStorage, writeWebStorage } from "./web-storage";

/**
 * The one browser session a reauthentication refused, by its session id: the
 * server's name for it, which signs nobody in. The session is a cookie only
 * the server can end, so a refusal is recorded before its sign-out, and in
 * `localStorage`, so that a reload after a failed sign-out still doesn't open
 * that account. The record matches that session alone. Once the session is
 * gone it means nothing, so nothing has to remove it, and the next refusal
 * replaces it. Native keeps its own session apart from a refused one and
 * records nothing.
 */
const storageKey = "deskohub.refused-session";

/** The refusal this page recorded while storage refused it. */
let unsaved: string | null = null;
const listeners = new Set<() => void>();

/** The refused session's id, or `null` when there is none. */
export const refusedSession = (): string | null =>
  unsaved ?? Option.getOrNull(readWebStorage(storageKey));

export const refuseSession = (sessionId: string): void => {
  unsaved = Option.isSome(writeWebStorage(storageKey, sessionId))
    ? null
    : sessionId;
  for (const listener of listeners) listener();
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
