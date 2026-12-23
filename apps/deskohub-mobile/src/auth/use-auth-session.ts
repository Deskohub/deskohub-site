import { authClient } from "./auth-client";
import {
  type AuthSessionState,
  toAuthSessionState,
} from "./auth-session-state";
import { useRefusedSession } from "./refused-session";
import { useSessionQuestion } from "./session-question";

const unconfirmed: AuthSessionState = { status: "unconfirmed" };

/**
 * The session the app runs under: on native the cookie the Expo client keeps
 * in SecureStore (restored on launch), on web the site's own cookie. None is
 * confirmed while a web sign-in still asks whose session it holds.
 */
export const useAuthSession = (): AuthSessionState => {
  const session = toAuthSessionState(
    authClient.useSession(),
    useRefusedSession()
  );
  return useSessionQuestion() === null ? session : unconfirmed;
};
