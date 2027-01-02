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
 * The browser's session as Better Auth's client keeps it, for tests that mock
 * `auth.client` with `authClient` and sign accounts in and out.
 */
export const makeBrowserAccountSession = () => {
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
  const snapshot = (): SessionSnapshot => ({
    data: signedIn(account),
    error: null,
    isPending: false,
    isRefetching: false,
    refetch: async () => {
      for (const listener of listeners) listener(snapshot());
    },
  });
  return {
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
    /** Who the session belongs to from the next check on. */
    signIn: (next: CustomerAccountId | undefined) => {
      account = next;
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
