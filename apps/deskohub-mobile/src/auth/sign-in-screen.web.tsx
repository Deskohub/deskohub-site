import { Duration, Effect, Exit, Fiber, Option } from "effect";
import { Redirect, router, useLocalSearchParams } from "expo-router";
import { useEffect, useRef, useState } from "react";
import { SignInResources } from "../account/workspace-resources";
import { trackSignInStarted } from "../analytics/events";
import type { AppLocale } from "../i18n/app-locale";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import {
  BodyText,
  Button,
  LiveMessage,
  Screen,
  TextField,
} from "../ui/controls";
import { AppSignInCodeStep } from "./app-sign-in-code-step.web";
import { AppSignInContinueStep } from "./app-sign-in-continue-step";
import { appSignInEmailHeading } from "./app-sign-in-email-heading";
import { AppSignInEmailStep } from "./app-sign-in-email-step";
import { AppSignInFinishedInAppStep } from "./app-sign-in-finished-in-app-step";
import { AppSignInGoogleStep } from "./app-sign-in-google-step";
import { AppSignInLinkStep } from "./app-sign-in-link-step";
import {
  capturedGoogleSignInReturn,
  capturedNativeSignInStart,
} from "./auth-location.web";
import {
  type AuthUser,
  isFreshSignIn,
  safeReturnPath,
} from "./auth-session-state";
import {
  closeTabWhenAppTakesOver,
  currentHandoffTabPage,
} from "./close-tab-on-handoff";
import {
  GoogleSignInButton,
  useGoogleSignInEnabled,
} from "./google/google-sign-in-button";
import { startWebGoogleSignIn } from "./google/web-google-sign-in";
import type { NativeHandoffRequest } from "./native-handoff-request";
import { ReauthenticationShield } from "./reauthentication-shield";
import { forgetRefusedSession } from "./refused-session";
import { RefusedSessionStep } from "./refused-session-step";
import {
  signInEmailLinkLifetime,
  watchSignInElsewhere,
} from "./sign-in-elsewhere-watch";
import { webSignInFailureMessage } from "./sign-in-failure-message";
import { signInResendAvailableAt } from "./sign-in-resend-gate";
import type { SignInScreenProps } from "./sign-in-screen.native";
import { signInStep } from "./sign-in-step";
import type { SignInStepNotice } from "./sign-in-step-message";
import { useAuthSession } from "./use-auth-session";
import {
  firstFailure,
  firstSuccess,
  standaloneTaskRuntime,
  useAuthTask,
} from "./use-auth-task";
import {
  clearNativeHandoffRequest,
  loadNativeHandoffRequest,
} from "./web-native-request-store";
import { loadReauthenticatingUser } from "./web-reauthentication-store";
import {
  appAccountEmail,
  completeWebCodeSignIn,
  completeWebPasskeySignIn,
  finishSignIn,
  isSignInAttemptCompleted,
  prepareNativeHandoffEmail,
  prepareReauthenticationEmail,
  reauthenticationExpectation,
  type SentSignInEmail,
  sendSignInEmail,
  signInEmailField,
  type WebAccountExpectation,
} from "./web-sign-in";
import {
  WebSignInFailure,
  type WebSignInFailureReason,
} from "./web-sign-in-failure";

const signInStatus = ({
  restoring,
  returningToApp,
  sending,
  verifying,
  locale,
}: {
  readonly restoring: boolean;
  readonly returningToApp: boolean;
  readonly sending: boolean;
  readonly verifying: boolean;
  readonly locale: AppLocale;
}): string | undefined => {
  if (restoring) return m.signin_restoring({}, { locale });
  if (returningToApp) return m.signin_returning_to_app({}, { locale });
  if (sending) return m.signin_sending({}, { locale });
  if (verifying) return m.signin_verifying_code({}, { locale });
  return undefined;
};

/** The sign-in status takes the five newest attempts at most. */
const heldSignInAttempts = 5;

const emailPattern = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

const unexpected = () =>
  new WebSignInFailure({ operation: "send-email", reason: "failed" });

const finishGoogleSignIn = (request: Option.Option<NativeHandoffRequest>) =>
  finishSignIn(request, "google");

/**
 * `/app/sign-in` on the web: email, then the sign-in code (or the link in the
 * email), or only the link when the email carries no code. Opened by the native app with `?native=1`, it hands the finished
 * sign-in back to the app; a fresh browser session can continue without
 * signing in again, unless the app asked to reauthenticate.
 */
export function SignInScreen({ passkeyOption }: SignInScreenProps) {
  const locale = useAppLocale();
  const session = useAuthSession();
  const params = useLocalSearchParams<{
    prompt?: string;
    return_to?: string;
  }>();
  const [nativeRequest] = useState(() => loadNativeHandoffRequest(Date.now()));
  // Opened from the app: every step takes the app's sign-in layout.
  const openedByApp = Option.isSome(nativeRequest);
  // The app asked this page to start Google at once, or Google brought the
  // browser back here from an attempt this browser started.
  const [googleStart] = useState(capturedNativeSignInStart);
  const [googleReturn] = useState(capturedGoogleSignInReturn);
  // What Google's return said when it didn't sign in; until the next try.
  const [googleReturnFailure, setGoogleReturnFailure] = useState<
    WebSignInFailureReason | undefined
  >(() =>
    Option.match(googleReturn, {
      onNone: () => undefined,
      onSome: ({ kind }) => {
        if (kind === "cancelled") return "google-cancelled";
        return kind === "failed" ? "google-failed" : undefined;
      },
    })
  );
  // Google signed in and this page hasn't finished that sign-in or let it go.
  const [googleReturnOpen, setGoogleReturnOpen] = useState(() =>
    Option.exists(googleReturn, ({ kind }) => kind === "signed-in")
  );
  // The customer chose email over Google on a page the app opened for Google.
  const [chosenEmail, setChosenEmail] = useState(false);
  const googleEnabled = useGoogleSignInEnabled();
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [sent, setSent] = useState<SentSignInEmail>();
  const [invalidEmail, setInvalidEmail] = useState(false);
  const [useAnotherAccount, setUseAnotherAccount] = useState(false);
  const [passkeyPending, setPasskeyPending] = useState(false);
  // A new email went out from the code or link step; said until the next try.
  const [resent, setResent] = useState(false);
  // What paces the next email for the sent address: the latest instant the
  // server named and whether a wrong code waived the page's own cooldown.
  // It lasts until another email goes out, through later tries.
  const [resendGate, setResendGate] =
    useState<Omit<Parameters<typeof signInResendAvailableAt>[0], "sentAt">>();
  // The sign-in attempts of the emails sent in this visit, newest last: an
  // older email's link still signs in once.
  const [attempts, setAttempts] = useState<readonly string[]>([]);
  // One of them signed in elsewhere, in the app through the email's link.
  const [signedInInApp, setSignedInInApp] = useState(false);
  // Google's return goes on to where the page that left for Google would have.
  const returnPath = safeReturnPath(
    Option.match(googleReturn, {
      onNone: () => params.return_to,
      onSome: (found) => found.returnPath,
    })
  );

  const send = useAuthTask(
    standaloneTaskRuntime,
    (address: string, expectation: WebAccountExpectation) =>
      prepareNativeHandoffEmail({
        openedByApp: Option.isSome(nativeRequest),
        currentRequest: loadNativeHandoffRequest(Date.now()),
      }).pipe(
        Effect.andThen(prepareReauthenticationEmail(expectation, returnPath)),
        Effect.andThen(sendSignInEmail(address, locale))
      ),
    unexpected
  );
  // A web reauthentication must come back as the account it started from:
  // the one this page's browser session had when the page first read it,
  // else the one stored for it. A later sign-in on this page, by code or by
  // passkey, never replaces it.
  const reauthenticating =
    params.prompt === "login" && Option.isNone(nativeRequest);
  const [pageSession, setPageSession] = useState<{
    readonly user: AuthUser | undefined;
  }>();
  const sessionUserId =
    session.status === "signed-in" ? session.user.id : undefined;
  const sessionEmail =
    session.status === "signed-in" ? session.user.email : undefined;
  const sessionRead = session.status !== "restoring";
  useEffect(() => {
    if (!sessionRead) return;
    const user =
      sessionUserId === undefined || sessionEmail === undefined
        ? undefined
        : { id: sessionUserId, email: sessionEmail };
    setPageSession((known) => known ?? { user });
  }, [sessionRead, sessionUserId, sessionEmail]);
  // A read found the browser signed out: a refused account's sign-out is done.
  useEffect(() => {
    if (session.status === "signed-out") forgetRefusedSession();
  }, [session.status]);
  // Its email goes only to that account, through any start over.
  const emailField = signInEmailField({
    reauthenticating,
    pageSession,
    appAccountEmail: appAccountEmail(nativeRequest),
  });
  const verify = useAuthTask(
    standaloneTaskRuntime,
    (address: string, entered: string, expectation: WebAccountExpectation) =>
      completeWebCodeSignIn(address, entered, expectation, locale).pipe(
        Effect.andThen(finishSignIn(nativeRequest, "code"))
      ),
    unexpected
  );
  const handoff = useAuthTask(standaloneTaskRuntime, finishSignIn, unexpected);
  // The passkey option signed in on this page, so it finishes the same way,
  // after the same account check as a code.
  const passkey = useAuthTask(
    standaloneTaskRuntime,
    (expectation: WebAccountExpectation) =>
      completeWebPasskeySignIn(expectation).pipe(
        Effect.andThen(finishSignIn(nativeRequest, "passkey"))
      ),
    unexpected
  );

  // Leaving for Google; it succeeds once the browser is on its way.
  const leaveForGoogle = useAuthTask(
    standaloneTaskRuntime,
    startWebGoogleSignIn,
    unexpected
  );
  // Google signed the browser in; this page finishes the sign-in as for a
  // code. Google is offered only for a sign-in without an account to keep.
  const google = useAuthTask(
    standaloneTaskRuntime,
    finishGoogleSignIn,
    unexpected
  );

  const reauthenticate =
    params.prompt === "login" ||
    Option.exists(nativeRequest, (request) => request.reauthenticate);
  const finished = firstSuccess(
    verify.state,
    handoff.state,
    passkey.state,
    google.state
  );

  useEffect(() => {
    if (finished === undefined) return;
    if (finished.kind === "app") {
      clearNativeHandoffRequest();
      globalThis.location.assign(finished.url);
      closeTabWhenAppTakesOver(currentHandoffTabPage());
    } else {
      router.replace(returnPath);
    }
  }, [finished, returnPath]);

  // A passkey sign-in being finished routes on once it is done, so the
  // session it created doesn't redirect before then.
  const finishingPasskey = passkey.state.status === "running";
  // So does Google's: from its return until the sign-in is finished.
  const finishingGoogle = googleReturnOpen && google.state.status !== "failed";

  // Google's return finishes the sign-in once the page has read the session
  // Google left; without one, Google didn't sign in.
  const googleFinishStarted = useRef(false);
  useEffect(() => {
    if (!finishingGoogle || session.status === "restoring") return;
    if (googleFinishStarted.current) return;
    googleFinishStarted.current = true;
    if (session.status === "signed-in") {
      void google.start(nativeRequest);
      return;
    }
    setGoogleReturnOpen(false);
    setGoogleReturnFailure("google-failed");
  }, [finishingGoogle, session.status, google.start, nativeRequest]);

  // The app asked this page to start Google: it leaves at once, unless the
  // app's request is a reauthentication, which keeps to its email. The app
  // recorded the start.
  const startsGoogleAtOnce =
    Option.isSome(googleStart) &&
    !reauthenticate &&
    Option.isNone(googleReturn);
  const autoStartedGoogle = useRef(false);
  const leaveForGoogleNow = leaveForGoogle.start;
  useEffect(() => {
    if (autoStartedGoogle.current) return;
    autoStartedGoogle.current = true;
    if (!startsGoogleAtOnce) return;
    void leaveForGoogleNow({
      locale,
      returnPath,
      nativeState: Option.getOrUndefined(
        Option.map(nativeRequest, (request) => request.state)
      ),
    });
  }, [
    startsGoogleAtOnce,
    leaveForGoogleNow,
    returnPath,
    nativeRequest,
    locale,
  ]);

  // The browser can show this page again from its history after it left for
  // Google; it then stops waiting on the way out.
  const resetLeaveForGoogle = leaveForGoogle.reset;
  useEffect(() => {
    const restored = (event: { readonly persisted?: boolean }) => {
      if (event.persisted === true) resetLeaveForGoogle();
    };
    globalThis.addEventListener?.("pageshow", restored);
    return () => globalThis.removeEventListener?.("pageshow", restored);
  }, [resetLeaveForGoogle]);

  const continueAs =
    session.status === "signed-in" &&
    Option.isSome(nativeRequest) &&
    !reauthenticate &&
    !useAnotherAccount &&
    !finishingPasskey &&
    !finishingGoogle &&
    isFreshSignIn(session.signedInAt, Date.now()) &&
    handoff.state.status !== "failed"
      ? session.user.email
      : undefined;
  const step = signInStep(continueAs, sent);

  // While the page opened by the app waits on the email, it asks whether the
  // email's link signed in in the app, until the newest link expires. It
  // asks only on the code and link steps, and stops once it checks a code,
  // hands off, or finishes a sign-in itself, so it never closes the page
  // during its own hand-off.
  const waitingForEmail =
    openedByApp &&
    sent !== undefined &&
    (step === "code" || step === "link") &&
    attempts.length > 0 &&
    finished === undefined &&
    verify.state.status !== "running" &&
    handoff.state.status !== "running" &&
    !finishingPasskey &&
    !signedInInApp;
  const watchUntil = waitingForEmail
    ? sent.sentAt + Duration.toMillis(signInEmailLinkLifetime)
    : undefined;
  useEffect(() => {
    if (watchUntil === undefined) return;
    const watch = Effect.runFork(
      watchSignInElsewhere({
        page: currentHandoffTabPage(),
        until: watchUntil,
        isCompleted: isSignInAttemptCompleted(attempts),
        forgetSignIn: clearNativeHandoffRequest,
      }).pipe(
        Effect.flatMap((signedIn) =>
          Effect.sync(() => {
            if (signedIn) setSignedInInApp(true);
          })
        )
      )
    );
    return () => {
      Effect.runFork(Fiber.interrupt(watch));
    };
  }, [watchUntil, attempts]);

  if (
    session.status === "signed-in" &&
    Option.isNone(nativeRequest) &&
    !reauthenticate &&
    !finishingPasskey &&
    !finishingGoogle &&
    finished === undefined
  ) {
    return <Redirect href={returnPath} />;
  }

  // Signing out of the refused account failed. While the refusal still
  // tries, the page keeps showing the sign-in it checks.
  if (
    session.status === "refused" &&
    verify.state.status !== "running" &&
    !finishingPasskey
  ) {
    return <RefusedSessionStep />;
  }

  const failure = firstFailure(
    handoff.state,
    passkey.state,
    google.state,
    leaveForGoogle.state,
    verify.state,
    send.state
  );
  const failureReason = failure?.reason ?? googleReturnFailure;
  const alert = invalidEmail
    ? m.signin_error_invalid_email({}, { locale })
    : failureReason && webSignInFailureMessage(failureReason, locale);
  // Leaving for Google holds the page until the browser is gone.
  const leavingForGoogle =
    leaveForGoogle.state.status !== "idle" &&
    leaveForGoogle.state.status !== "failed";
  // One sign-in method at a time: a passkey ceremony holds the others from
  // its prompt until its sign-in is checked, and they hold it.
  const busy =
    passkeyPending ||
    leavingForGoogle ||
    finishingGoogle ||
    [send.state, verify.state, handoff.state, passkey.state].some(
      (state) => state.status === "running"
    );
  // Google, for a sign-in without an account to keep: never a
  // reauthentication, whose address is locked to its account.
  const googleOffered =
    googleEnabled && !reauthenticate && emailField.kind === "free";

  const startGoogle = () => {
    if (busy) return;
    setGoogleReturnOpen(false);
    setGoogleReturnFailure(undefined);
    setInvalidEmail(false);
    send.reset();
    verify.reset();
    handoff.reset();
    passkey.reset();
    google.reset();
    // A page the app opened records nothing: the app recorded the start.
    if (!openedByApp) trackSignInStarted("google");
    void leaveForGoogle.start({
      locale,
      returnPath,
      nativeState: Option.getOrUndefined(
        Option.map(nativeRequest, (request) => request.state)
      ),
    });
  };

  const status = signInStatus({
    restoring: session.status === "restoring",
    returningToApp: finished?.kind === "app",
    sending: send.state.status === "running",
    verifying: verify.state.status === "running",
    locale,
  });

  const accountExpectation = () =>
    reauthenticationExpectation({
      reauthenticating,
      sessionUserId: pageSession?.user?.id,
      storedUserId: reauthenticating
        ? loadReauthenticatingUser(Date.now())
        : Option.none(),
    });

  const handlePasskeySignedIn = () => void passkey.start(accountExpectation());

  // Enter in a field submits too, so each submission checks that no other
  // sign-in method is running.
  const submitEmail = () => {
    if (busy || emailField.kind === "waiting") return;
    const address =
      emailField.kind === "locked" ? emailField.email : email.trim();
    const valid = emailPattern.test(address);
    setInvalidEmail(!valid);
    if (!valid) return;
    void send.start(address, accountExpectation()).then((exit) => {
      const sentEmail = Option.flatMap(exit, Exit.getSuccess);
      if (Option.isNone(sentEmail)) return;
      trackSignInStarted("link");
      emailSent(sentEmail.value);
    });
  };

  const emailSent = (sentEmail: SentSignInEmail) => {
    setSent(sentEmail);
    const attempt = sentEmail.signInAttempt;
    if (Option.isSome(attempt)) {
      setAttempts((held) =>
        [...held, attempt.value].slice(-heldSignInAttempts)
      );
    }
    setResendGate({
      nextSignInEmailAt: sentEmail.nextSignInEmailAt,
      cooldownWaived: false,
    });
  };

  const verifyCode = (entered: string) => {
    if (busy || sent?.signInCode !== true) return;
    if (openedByApp) {
      // Checking another code clears what the last resend said.
      send.reset();
      setResent(false);
    }
    void verify
      .start(sent.email, entered.trim(), accountExpectation())
      .then((exit) => {
        if (!openedByApp) return;
        const failure = Option.flatMap(exit, Exit.findErrorOption);
        if (Option.isNone(failure)) return;
        // A rejected code leaves the boxes empty for the next one, as on
        // the site, so a pasted or suggested code replaces it whole.
        setCode("");
        const { reason } = failure.value;
        if (reason === "wrong-code" || reason === "too-many-attempts") {
          setResendGate((gate) => gate && { ...gate, cooldownWaived: true });
        }
      });
  };
  const submitCode = () => verifyCode(code);

  // Another email to the same address, from the code or link step. It
  // replaces the sent email, so the wait for the next one starts over, and
  // the new code starts a fresh entry.
  const resendEmail = () => {
    if (busy || sent === undefined) return;
    setResent(false);
    void send.start(sent.email, accountExpectation()).then((exit) => {
      const sentEmail = Option.flatMap(exit, Exit.getSuccess);
      if (Option.isNone(sentEmail)) {
        // A refusal that names the server's next instant is the latest word.
        const refusedUntil = Option.flatMap(exit, Exit.findErrorOption).pipe(
          Option.flatMap(({ nextSignInEmailAt }) =>
            Option.fromUndefinedOr(nextSignInEmailAt)
          )
        );
        if (Option.isSome(refusedUntil)) {
          setResendGate(
            (gate) => gate && { ...gate, nextSignInEmailAt: refusedUntil }
          );
        }
        return;
      }
      emailSent(sentEmail.value);
      setCode("");
      setResent(true);
      verify.reset();
    });
  };

  const startOver = () => {
    setGoogleReturnOpen(false);
    setGoogleReturnFailure(undefined);
    google.reset();
    leaveForGoogle.reset();
    setSent(undefined);
    setAttempts([]);
    setResendGate(undefined);
    setCode("");
    setResent(false);
    setUseAnotherAccount(true);
    send.reset();
    verify.reset();
    handoff.reset();
    passkey.reset();
  };

  if (Option.isSome(nativeRequest)) {
    const verifyFailure =
      verify.state.status === "failed" ? verify.state.failure : undefined;
    // A refused resend outranks the earlier code result, so it is seen.
    const stepFailure = firstFailure(handoff.state, send.state, verify.state);
    const resentNotice: SignInStepNotice | undefined = resent
      ? {
          tone: "positive",
          text:
            step === "link"
              ? m.signin_link_resent({}, { locale })
              : m.signin_code_resent({}, { locale }),
        }
      : undefined;
    const notice: SignInStepNotice | undefined = stepFailure
      ? {
          tone: "error",
          text: webSignInFailureMessage(stepFailure.reason, locale),
        }
      : resentNotice;
    const resendAvailableAt =
      sent === undefined || resendGate === undefined
        ? 0
        : signInResendAvailableAt({ sentAt: sent.sentAt, ...resendGate });
    // Once signed in, the page stays busy until the app takes over.
    const finishing = finished !== undefined;
    const resending = send.state.status === "running";

    if (signedInInApp) return <AppSignInFinishedInAppStep />;
    const googleStep =
      !chosenEmail &&
      !reauthenticate &&
      (Option.isSome(googleStart) || Option.isSome(googleReturn));
    if (googleStep) {
      const googleFailure = failureReason;
      let googlePhase: "leaving" | "returning" | "waiting" = "waiting";
      if (finishingGoogle || finished !== undefined) googlePhase = "returning";
      else if (leavingForGoogle) googlePhase = "leaving";
      return (
        <AppSignInGoogleStep
          phase={googlePhase}
          notice={
            googleFailure === undefined
              ? undefined
              : {
                  tone: googleFailure === "google-cancelled" ? "info" : "error",
                  message: webSignInFailureMessage(googleFailure, locale),
                }
          }
          onRetry={startGoogle}
          onUseEmail={() => {
            startOver();
            setChosenEmail(true);
          }}
        />
      );
    }
    if (step === "continue") {
      return (
        <AppSignInContinueStep
          email={continueAs ?? ""}
          onContinue={() => void handoff.start(nativeRequest, "continue")}
          continuing={handoff.state.status === "running" || finishing}
          notice={notice}
          onUseDifferentEmail={startOver}
        />
      );
    }
    const exhausted = verifyFailure?.reason === "too-many-attempts";
    if (step === "code") {
      return (
        <AppSignInCodeStep
          email={sent?.email ?? ""}
          code={code}
          onCodeChange={setCode}
          onSubmit={verifyCode}
          checking={
            verify.state.status === "running" ||
            handoff.state.status === "running" ||
            finishing
          }
          invalid={
            verifyFailure?.reason === "wrong-code" ||
            verifyFailure?.reason === "expired-code"
          }
          exhausted={exhausted}
          notice={notice}
          resendAvailableAt={resendAvailableAt}
          onResend={resendEmail}
          resending={resending}
          onUseDifferentEmail={startOver}
        />
      );
    }
    if (step === "link") {
      return (
        <AppSignInLinkStep
          email={sent?.email ?? ""}
          notice={notice}
          resendAvailableAt={resendAvailableAt}
          onResend={resendEmail}
          resending={resending}
          onUseDifferentEmail={startOver}
        />
      );
    }
    const heading = appSignInEmailHeading(nativeRequest.value, locale);
    return (
      <AppSignInEmailStep
        title={heading.title}
        body={heading.body}
        illustration={
          heading.confirmsAccount ? <ReauthenticationShield /> : undefined
        }
        email={{
          value: emailField.kind === "locked" ? emailField.email : email,
          locked: emailField.kind === "locked",
          onChange: (value) => {
            setEmail(value);
            setInvalidEmail(false);
          },
        }}
        submitLabel={m.signin_send_code({}, { locale })}
        onSubmit={submitEmail}
        busy={resending || finishing}
        error={
          invalidEmail ? m.signin_error_email_format({}, { locale }) : alert
        }
      />
    );
  }

  return (
    <Screen
      title={
        step === "code" || step === "link"
          ? m.signin_sent_title({}, { locale })
          : m.signin_title({}, { locale })
      }
    >
      {reauthenticate && step === "email" && (
        <BodyText>{m.signin_reauthenticate_body({}, { locale })}</BodyText>
      )}
      {step === "continue" && (
        <>
          <BodyText>{m.signin_continue_as_body({}, { locale })}</BodyText>
          <Button
            label={m.signin_continue_as(
              { email: continueAs ?? "" },
              { locale }
            )}
            onPress={() => void handoff.start(nativeRequest, "continue")}
            disabled={busy}
          />
          <Button
            variant="secondary"
            label={m.signin_use_another_email({}, { locale })}
            onPress={startOver}
            disabled={busy}
          />
        </>
      )}
      {step === "email" && (
        <>
          <TextField
            label={m.signin_email_label({}, { locale })}
            value={emailField.kind === "locked" ? emailField.email : email}
            onChangeText={setEmail}
            onSubmitEditing={submitEmail}
            autoComplete="email"
            inputMode="email"
            keyboardType="email-address"
            textContentType="emailAddress"
            editable={!busy && emailField.kind !== "locked"}
          />
          <Button
            label={m.signin_send_link({}, { locale })}
            onPress={submitEmail}
            disabled={busy || emailField.kind === "waiting"}
          />
        </>
      )}
      {step === "code" && (
        <>
          <BodyText>
            {m.signin_sent_code_body({ email: sent?.email ?? "" }, { locale })}
          </BodyText>
          <TextField
            label={m.signin_code_label({}, { locale })}
            value={code}
            onChangeText={setCode}
            onSubmitEditing={submitCode}
            autoComplete="one-time-code"
            inputMode="numeric"
            textContentType="oneTimeCode"
            editable={!busy}
          />
          <Button
            label={m.signin_verify_code({}, { locale })}
            onPress={submitCode}
            disabled={busy || code.trim() === ""}
          />
          <Button
            variant="secondary"
            label={m.signin_use_another_email({}, { locale })}
            onPress={startOver}
            disabled={busy}
          />
        </>
      )}
      {step === "link" && (
        <>
          <BodyText>
            {m.signin_sent_link_body({ email: sent?.email ?? "" }, { locale })}
          </BodyText>
          <Button
            variant="secondary"
            label={m.signin_use_another_email({}, { locale })}
            onPress={startOver}
            disabled={busy}
          />
        </>
      )}
      {/* Mounted across the steps, so a step change can't interrupt a
          passkey ceremony before its sign-in is checked. It waits for the
          page's first session read, which fixes the account a
          reauthentication expects. */}
      {pageSession !== undefined &&
        passkeyOption?.({
          onSignedIn: handlePasskeySignedIn,
          disabled: busy,
          onPendingChange: setPasskeyPending,
        })}
      {step === "email" && googleOffered && (
        <GoogleSignInButton
          onPress={startGoogle}
          busy={leavingForGoogle}
          disabled={busy && !leavingForGoogle}
        />
      )}
      {step === "email" && !reauthenticate && <SignInResources />}
      <LiveMessage role="status" message={status} />
      <LiveMessage role="alert" message={alert} />
    </Screen>
  );
}
