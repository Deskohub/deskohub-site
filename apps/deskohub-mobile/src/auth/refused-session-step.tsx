import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { BodyText, Button, LiveMessage, Screen } from "../ui/controls";
import type { AuthSessionState } from "./auth-session-state";
import { SignOutFailure } from "./sign-out-request";
import { standaloneTaskRuntime, useAuthTask } from "./use-auth-task";
import { endRefusedSession } from "./web-sign-in";
import type { WebSignInFailure } from "./web-sign-in-failure";

const signOutAgain = () => endRefusedSession;
const unexpected = () => new SignOutFailure();

/**
 * Whether a web sign-in page shows {@link RefusedSessionStep} in place of its
 * own steps: while the browser holds a refused session that no attempt is
 * still signing out. An attempt that did sign it out counts, though the page
 * holds the ended session until its next read.
 */
export const asksForSignOut = (
  session: AuthSessionState,
  attempting: boolean,
  failure: WebSignInFailure | undefined
): boolean =>
  session.status === "refused" && !attempting && failure?.signedOut !== true;

/**
 * What the web sign-in pages show while the browser is still signed in to an
 * account a reauthentication refused, because signing out failed. It is the
 * only step until the sign-out works: nothing of that account opens. The
 * page moves on by itself once a session read finds the browser signed out.
 */
export function RefusedSessionStep() {
  const locale = useAppLocale();
  const signingOut = useAuthTask(
    standaloneTaskRuntime,
    signOutAgain,
    unexpected
  );
  const running = signingOut.state.status === "running";
  return (
    <Screen title={m.signin_refused_session_title({}, { locale })}>
      <BodyText>{m.signin_refused_session_body({}, { locale })}</BodyText>
      <Button
        label={m.account_sign_out({}, { locale })}
        onPress={() => void signingOut.start()}
        busy={running}
      />
      <LiveMessage
        role="status"
        message={running ? m.account_signing_out({}, { locale }) : undefined}
      />
      <LiveMessage
        role="alert"
        message={
          signingOut.state.status === "failed"
            ? m.account_sign_out_failed({}, { locale })
            : undefined
        }
      />
    </Screen>
  );
}
