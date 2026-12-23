import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { BodyText, Button, LiveMessage, Screen } from "../ui/controls";
import type { AuthSessionState } from "./auth-session-state";
import { SignOutFailure } from "./sign-out-request";
import { standaloneTaskRuntime, useAuthTask } from "./use-auth-task";
import { endRefusedSession } from "./web-sign-in";
import type {
  WebSignInFailure,
  WebSignInFailureReason,
} from "./web-sign-in-failure";

const signOutAgain = () => endRefusedSession;
const unexpected = () => new SignOutFailure();

/**
 * What a web sign-in page makes of its failed attempt and the browser's
 * session: whether to ask for the sign-out, and the reason to show if not.
 * An attempt that signed the account out doesn't ask, though the page holds
 * the ended session until its next read. A session the attempt could neither
 * read nor sign out isn't recorded, so the page that refused it asks for as
 * long as it can't be read. Any answer ends that, since it may be another,
 * correct sign-in.
 */
export const refusedSessionStanding = (
  status: AuthSessionState["status"],
  failure: Pick<WebSignInFailure, "reason" | "signedOut"> | undefined
): {
  readonly asksToSignOut: boolean;
  readonly reason: WebSignInFailureReason | undefined;
} => {
  const reason = failure?.reason;
  if (reason !== "reauthentication-not-signed-out") {
    return {
      asksToSignOut: status === "refused" && failure?.signedOut !== true,
      reason,
    };
  }
  return {
    asksToSignOut: status !== "signed-in" && status !== "signed-out",
    reason: status === "signed-out" ? "reauthentication-unconfirmed" : reason,
  };
};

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
