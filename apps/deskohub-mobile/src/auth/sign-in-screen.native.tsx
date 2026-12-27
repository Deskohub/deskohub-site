import { Effect, Option } from "effect";
import { Redirect, router, useLocalSearchParams } from "expo-router";
import Mail from "lucide-react-native/icons/mail";
import { type ReactNode, useEffect, useRef, useState } from "react";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SignInResources } from "../account/workspace-resources";
import { trackSignInCompleted } from "../analytics/events";
import type { AppLocale } from "../i18n/app-locale";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { Button } from "../ui/controls";
import { Notice, type NoticeTone } from "../ui/notice";
import { Text } from "../ui/text";
import { color, space } from "../ui/tokens";
import { useViewport } from "../ui/viewport";
import { QuietUpdateOffer } from "../updates/update-offer-card";
import { AuthPhotoSheet } from "./auth-photo-sheet";
import {
  type GoogleReturn,
  readGoogleReturnParams,
} from "./google/google-sign-in";
import {
  GoogleSignInButton,
  useGoogleSignInEnabled,
} from "./google/google-sign-in-button";
import { nativeAuthRuntime } from "./native-auth-runtime";
import {
  resumeGoogleSignIn,
  signInWithEmail,
  signInWithGoogle,
} from "./native-sign-in";
import {
  type NativeSignInFailure,
  SignInUnavailable,
} from "./native-sign-in-errors";
import { nativeSignInFailureMessage } from "./sign-in-failure-message";
import { SignInLocale } from "./sign-in-locale";
import { SignInMasthead } from "./sign-in-masthead";
import { isSignInRetry } from "./sign-in-retry";
import type { SignedInAs } from "./signed-in-as";
import { useAuthSession } from "./use-auth-session";
import { useAuthTask } from "./use-auth-task";

/**
 * What the sign-in screen gives its passkey option. A screen runs one
 * sign-in method at a time, so a ceremony can't change the session while
 * another method finishes, or the other way round.
 */
export interface PasskeyOptionProps {
  /**
   * Runs once the passkey has signed in: it records the sign-in and, on the
   * web page, checks the account and hands the session to the app that asked
   * for it.
   */
  readonly onSignedIn: (answered: Option.Option<SignedInAs>) => void;
  /** Another sign-in method is running, so the option can't start. */
  readonly disabled: boolean;
  /**
   * Called with `true` before the option's ceremony can change the session,
   * and with `false` only once `onSignedIn` has run or the ceremony ended.
   */
  readonly onPendingChange: (pending: boolean) => void;
  /**
   * The ceremony ended without a passkey: the customer closed the system
   * sheet, or this device has none. The screen then says so, instead of the
   * option returning silently. Without it the option settles both quietly.
   */
  readonly onNotUsed?: () => void;
}

/**
 * The sign-in screen's props. `passkeyOption` renders the passkey sign-in
 * option, which is delivered separately.
 */
export interface SignInScreenProps {
  readonly passkeyOption?: (option: PasskeyOptionProps) => ReactNode;
}

const recordPasskeySignIn = (): void => trackSignInCompleted("passkey");

const signInWithEmailNow = (locale: AppLocale) =>
  signInWithEmail(Option.none()).pipe(
    Effect.provideService(SignInLocale, locale)
  );
/**
 * Starts a Google sign-in, or resumes the one whose way back reached the
 * app instead of the page.
 */
const runGoogleSignIn = (mode: "start" | "resume", locale: AppLocale) =>
  (mode === "start" ? signInWithGoogle() : resumeGoogleSignIn()).pipe(
    Effect.provideService(SignInLocale, locale)
  );
const unexpected = () => new SignInUnavailable({});

interface ScreenNotice {
  readonly tone: NoticeTone;
  readonly message: string;
}

/**
 * What a browser attempt's failure tells the customer here: closing the
 * browser tab is a calm note, anything else says what went wrong.
 */
const browserFailureNotice = (
  failure: NativeSignInFailure,
  locale: AppLocale
): ScreenNotice =>
  failure._tag === "SignInCancelled"
    ? { tone: "info", message: m.signin_cancelled_notice({}, { locale }) }
    : { tone: "error", message: nativeSignInFailureMessage(failure, locale) };

/** What Google's way back says when it reached the app with an error. */
const googleReturnNotice = (
  googleReturn: Exclude<GoogleReturn["kind"], "signed-in">,
  locale: AppLocale
): ScreenNotice =>
  googleReturn === "cancelled"
    ? { tone: "info", message: m.signin_google_cancelled({}, { locale }) }
    : { tone: "error", message: m.signin_error_google({}, { locale }) };

/**
 * The native sign-in screen. "Continue with email" and "Continue with
 * Google" open the web sign-in page in an in-app browser tab; the session
 * lands back through the callback route, and the signed-in state redirects
 * home. Google shows only once the Workspace says it offers it. A cancelled
 * attempt or an unused passkey leaves a note above the actions.
 */
export function SignInScreen({ passkeyOption }: SignInScreenProps) {
  const locale = useAppLocale();
  const insets = useSafeAreaInsets();
  const { isWide } = useViewport();
  const session = useAuthSession();
  const { state, start, reset } = useAuthTask(
    nativeAuthRuntime,
    signInWithEmailNow,
    unexpected
  );

  const google = useAuthTask(nativeAuthRuntime, runGoogleSignIn, unexpected);
  const googleEnabled = useGoogleSignInEnabled();

  const [passkeyPending, setPasskeyPending] = useState(false);
  const [passkeyNotUsed, setPasskeyNotUsed] = useState(false);
  const [googleReturned, setGoogleReturned] =
    useState<Exclude<GoogleReturn["kind"], "signed-in">>();
  // Each attempt replaces the other methods' earlier notes, so none stays up
  // during and after it.
  const clearNotices = () => {
    reset();
    google.reset();
    setPasskeyNotUsed(false);
    setGoogleReturned(undefined);
  };
  const handlePasskeyPendingChange = (pending: boolean) => {
    if (pending) clearNotices();
    setPasskeyPending(pending);
  };
  const startEmail = () => {
    clearNotices();
    void start(locale);
  };
  const startGoogle = (mode: "start" | "resume") => {
    clearNotices();
    void google.start(mode, locale);
  };

  const params = useLocalSearchParams<{
    start?: string;
    google?: string;
    error?: string;
  }>();

  // Google's way back can reach the app as an App Link instead of the page
  // (see `resumeGoogleSignIn`). Once the attempt that went to Google has
  // settled, a success resumes it in the browser and an error says so here.
  const arrived = Option.getOrUndefined(readGoogleReturnParams(params))?.kind;
  const googleRunning = google.state.status === "running";
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per arrival; startGoogle changes every render.
  useEffect(() => {
    if (arrived === undefined || googleRunning) return;
    router.setParams({ google: undefined, error: undefined });
    if (arrived === "signed-in") startGoogle("resume");
    else {
      clearNotices();
      setGoogleReturned(arrived);
    }
  }, [arrived, googleRunning]);

  // "Start again" on a failed callback opens this screen to start a new
  // email sign-in once: the request is taken off the route before it runs,
  // and the guard holds it if the effect runs again first.
  const retry = isSignInRetry(params);
  const retried = useRef(false);
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs once per request; startEmail changes every render.
  useEffect(() => {
    if (!retry) {
      retried.current = false;
      return;
    }
    if (retried.current) return;
    retried.current = true;
    router.setParams({ start: undefined });
    startEmail();
  }, [retry]);

  if (session.status === "signed-in") return <Redirect href="/" />;

  const restoring = session.status === "restoring";
  const running = state.status === "running";
  const failure =
    (state.status === "failed" ? state.failure : undefined) ??
    (google.state.status === "failed" ? google.state.failure : undefined);
  const screenNotice = (): ScreenNotice | undefined => {
    if (passkeyNotUsed) {
      return {
        tone: "info",
        message: m.passkey_sign_in_not_used({}, { locale }),
      };
    }
    if (googleReturned !== undefined) {
      return googleReturnNotice(googleReturned, locale);
    }
    return failure && browserFailureNotice(failure, locale);
  };
  const notice = screenNotice();

  return (
    <AuthPhotoSheet
      title={m.signin_create_title({}, { locale })}
      body={m.signin_entry_subtitle({}, { locale })}
      compactMasthead={<SignInMasthead />}
      updateOffer={<QuietUpdateOffer backdrop="navy" />}
    >
      <View
        style={[
          styles.actions,
          !isWide && [
            styles.compactActions,
            { paddingBottom: insets.bottom + space.md },
          ],
        ]}
      >
        <Notice tone={notice?.tone ?? "info"} message={notice?.message} />
        <Button
          label={
            running
              ? m.signin_opening({}, { locale })
              : m.signin_continue_with_email({}, { locale })
          }
          icon={Mail}
          busy={running}
          onPress={startEmail}
          // A session re-read while the attempt runs keeps it busy, not
          // disabled.
          disabled={(restoring && !running) || passkeyPending || googleRunning}
        />
        {(passkeyOption !== undefined || googleEnabled) && (
          <View style={styles.divider}>
            <View style={styles.rule} />
            <Text variant="hint" style={styles.or}>
              {m.signin_or({}, { locale })}
            </Text>
            <View style={styles.rule} />
          </View>
        )}
        {passkeyOption?.({
          onSignedIn: recordPasskeySignIn,
          disabled: restoring || running || googleRunning,
          onPendingChange: handlePasskeyPendingChange,
          onNotUsed: () => setPasskeyNotUsed(true),
        })}
        {googleEnabled && (
          <GoogleSignInButton
            onPress={() => startGoogle("start")}
            busy={googleRunning}
            disabled={
              (restoring && !googleRunning) || running || passkeyPending
            }
          />
        )}
        <SignInResources />
      </View>
    </AuthPhotoSheet>
  );
}

const styles = StyleSheet.create({
  actions: { gap: space.md },
  compactActions: {
    paddingHorizontal: space.xxl,
    paddingTop: space.xl,
  },
  divider: { alignItems: "center", flexDirection: "row", gap: space.md },
  rule: { backgroundColor: color.line, flex: 1, height: 1 },
  or: { color: color.ink2 },
});
