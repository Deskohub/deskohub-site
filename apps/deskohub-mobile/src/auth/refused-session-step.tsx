import { Effect } from "effect";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { BodyText, Button, LiveMessage, Screen } from "../ui/controls";
import type { AuthSessionState } from "./auth-session-state";
import { type SessionQuestion, useSessionQuestion } from "./session-question";
import { SignOutFailure } from "./sign-out-request";
import { standaloneTaskRuntime, useAuthTask } from "./use-auth-task";
import { answerSessionQuestion, endRefusedSession } from "./web-sign-in";
import { WebSignInFailure } from "./web-sign-in-failure";

const unexpectedSignOut = () => new SignOutFailure();
const unexpectedRead = () =>
  new WebSignInFailure({ operation: "confirm-account", reason: "failed" });

const signOutAndAnswer = (question: SessionQuestion | null) =>
  Effect.map(endRefusedSession, () => question?.answer(null));

/**
 * Whether a web sign-in page shows {@link RefusedSessionStep} in place of its
 * own steps: while nothing says whose session the browser holds, or while it
 * holds a refused one that no attempt is still signing out. An attempt that
 * did sign it out counts, though the page holds the ended session until its
 * next read.
 */
export const useAsksToSignOut = (
  session: AuthSessionState,
  attempting: boolean,
  failure: WebSignInFailure | undefined
): boolean => {
  const question = useSessionQuestion();
  return (
    question !== null ||
    (session.status === "refused" && !attempting && failure?.signedOut !== true)
  );
};

/**
 * What the web sign-in pages show while a reauthentication can't go on with
 * the browser's session, and the only step until that is settled: nothing of
 * an account opens. When no read says whose session it is, the page can read
 * again or sign out. When it is a refused account that signing out failed
 * for, only signing out is left; the page moves on by itself once a session
 * read finds the browser signed out.
 */
export function RefusedSessionStep() {
  const locale = useAppLocale();
  const question = useSessionQuestion();
  const reading = useAuthTask(
    standaloneTaskRuntime,
    answerSessionQuestion,
    unexpectedRead
  );
  const signingOut = useAuthTask(
    standaloneTaskRuntime,
    signOutAndAnswer,
    unexpectedSignOut
  );
  // An answer still being dealt with keeps the question open.
  const isReading =
    reading.state.status === "running" ||
    (question !== null && reading.state.status === "succeeded");
  const isSigningOut = signingOut.state.status === "running";
  const failed = (() => {
    if (signingOut.state.status === "failed") {
      return m.account_sign_out_failed({}, { locale });
    }
    return question !== null
      ? m.signin_error_unavailable({}, { locale })
      : undefined;
  })();
  return (
    <Screen
      title={
        question === null
          ? m.signin_refused_session_title({}, { locale })
          : m.signin_reauthenticate_title({}, { locale })
      }
    >
      {question === null && (
        <BodyText>{m.signin_refused_session_body({}, { locale })}</BodyText>
      )}
      {question !== null && (
        <Button
          label={m.account_retry({}, { locale })}
          onPress={() => {
            signingOut.reset();
            void reading.start(question);
          }}
          busy={isReading}
          disabled={isSigningOut}
        />
      )}
      <Button
        variant={question === null ? "primary" : "secondary"}
        label={m.account_sign_out({}, { locale })}
        onPress={() => void signingOut.start(question)}
        busy={isSigningOut}
        disabled={isReading}
      />
      <LiveMessage
        role="status"
        message={
          isSigningOut ? m.account_signing_out({}, { locale }) : undefined
        }
      />
      <LiveMessage
        role="alert"
        message={isReading || isSigningOut ? undefined : failed}
      />
    </Screen>
  );
}
