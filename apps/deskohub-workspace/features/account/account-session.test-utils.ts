import { mock } from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import type { CustomerAccountId } from "./customer-account";

type SessionSnapshot = {
  readonly data: object | null;
  readonly error: null;
  readonly isPending: false;
  readonly isRefetching: false;
  readonly refetch: () => Promise<void>;
};

/**
 * Replaces Better Auth's browser client with a session the test signs accounts
 * in to and out of. Call it before importing what reads the session.
 */
export const mockBrowserAccountSession = () => {
  const listeners = new Set<(snapshot: SessionSnapshot) => void>();
  const signedIn = (account: CustomerAccountId | undefined) =>
    account
      ? {
          session: { expiresAt: new Date(Date.now() + 3_600_000) },
          user: {
            id: account,
            email: testEmailAddress("signed-in"),
            emailVerified: true,
          },
        }
      : null;
  let account: CustomerAccountId | undefined;
  let held: PromiseWithResolvers<void> | undefined;
  const snapshot = (): SessionSnapshot => ({
    data: signedIn(account),
    error: null,
    isPending: false,
    isRefetching: false,
    refetch: async () => {
      await held?.promise;
      for (const listener of listeners) listener(snapshot());
    },
  });
  mock.module("@/features/account/auth.client", () => ({
    authClient: {
      useSession: {
        get: snapshot,
        subscribe: (listener: (session: SessionSnapshot) => void) => {
          listeners.add(listener);
          listener(snapshot());
          return () => listeners.delete(listener);
        },
      },
    },
  }));
  return {
    /** Who the session belongs to from the next check on. */
    signIn: (next: CustomerAccountId | undefined) => {
      account = next;
    },
    /** Keeps every session check running until `releaseChecks`. */
    holdChecks: () => {
      held ??= Promise.withResolvers<void>();
    },
    releaseChecks: () => {
      held?.resolve();
      held = undefined;
    },
    /** Another tab signs in or out, and tells this one. */
    changeInAnotherTab: (next: CustomerAccountId | undefined) => {
      account = next;
      window.dispatchEvent(
        new StorageEvent("storage", { key: "deskohub.account-session-change" })
      );
    },
  };
};
