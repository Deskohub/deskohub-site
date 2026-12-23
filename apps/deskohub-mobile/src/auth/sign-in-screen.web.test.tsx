import {
  afterEach,
  beforeEach,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { parseJSON } from "better-auth/client";
import { Effect, Option } from "effect";
import { act, type ReactElement, type ReactNode } from "react";
import { View } from "react-native";
import { AppLocaleProvider } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { clientRoot } from "../testing/client-root";
import { eventually } from "../testing/eventually";
import { expoRouterStandIn } from "../testing/expo-router-stand-in";
import { Button, LiveMessage, Screen, TextField } from "../ui/controls";
import { find, findAll } from "../ui/testing/element-tree";
import { AppSignInCodeStep } from "./app-sign-in-code-step.web";
import { AppSignInContinueStep } from "./app-sign-in-continue-step";
import { AppSignInEmailStep } from "./app-sign-in-email-step";
import { AppSignInFinishedInAppStep } from "./app-sign-in-finished-in-app-step";
import { AppSignInGoogleStep } from "./app-sign-in-google-step";
import { AppSignInLinkStep } from "./app-sign-in-link-step";
import { nativeReturnUri } from "./auth-callback";
import type { AuthSessionState } from "./auth-session-state";
import type { GoogleReturn } from "./google/google-sign-in";
import { GoogleSignInButton } from "./google/google-sign-in-button";
import { ReauthenticationShield } from "./reauthentication-shield";
import { refusedSession, refuseSession } from "./refused-session";
import { RefusedSessionStep } from "./refused-session-step";
import {
  clearNativeHandoffRequest,
  loadNativeHandoffRequest,
  saveNativeHandoffRequest,
} from "./web-native-request-store";

let session: AuthSessionState = { status: "signed-out" };
mock.module("./use-auth-session", () => ({
  useAuthSession: () => session,
}));

const inert = () => null;
const routedTo: Array<unknown> = [];
mock.module("expo-router", () => ({
  ...expoRouterStandIn(),
  Redirect: inert,
  router: {
    canGoBack: () => false,
    back: inert,
    replace: (href: unknown) => {
      routedTo.push(href);
    },
  },
}));

/** What the page load's address asked for; each test sets its own. */
let startCapture: Option.Option<"google"> = Option.none();
let returnCapture: Option.Option<GoogleReturn & { returnPath: string }> =
  Option.none();
mock.module("./auth-location.web", () => ({
  capturedAuthCallback: () => ({ kind: "invalid" }),
  capturedNativeSignInStart: () => startCapture,
  capturedGoogleSignInReturn: () => returnCapture,
  prepareAuthLocation: () => undefined,
}));

/** A Better Auth client answer, as the page's auth client resolves it. */
type Answer = {
  readonly data: unknown;
  readonly error: Readonly<Record<string, unknown>> | null;
};
const ok = (data: unknown): Answer => ({ data, error: null });
const refused = (error: Readonly<Record<string, unknown>>): Answer => ({
  data: null,
  error,
});

/** What the fake server answers next, per request. */
let emailAnswers: Array<Answer> = [];
let codeAnswers: Array<Answer> = [];
let statusAnswers: Array<Answer> = [];
let statusAsked: Array<unknown> = [];
/** The hand-off mint's answer when a test holds it; else a server failure. */
let mintAnswer: Promise<Answer> | undefined;
/** Better Auth's answer to starting Google, and what the page asked. */
let socialAnswer: Answer = refused({ status: 500 });
let socialAsked: Array<unknown> = [];
let emailsSent = 0;
let signOutAnswer: Answer = ok({ success: true });
let emailedTo: Array<string> = [];
const next = (answers: Array<Answer>) => {
  const answer = answers.shift();
  if (!answer) throw new Error("The test gave the server no answer.");
  return answer;
};

mock.module("./auth-client.web", () => ({
  authClient: {
    $fetch: async (path: string, init?: { readonly body?: unknown }) => {
      if (path === "/native-handoff/mint" && mintAnswer) return mintAnswer;
      if (path !== "/sign-in-attempt/status") return refused({ status: 500 });
      statusAsked.push(init?.body);
      return statusAnswers.shift() ?? ok({ completed: false });
    },
    getSession: async () => ok(null),
    signIn: {
      magicLink: async ({ email }: { readonly email: string }) => {
        emailsSent += 1;
        emailedTo.push(email);
        // Better Auth's client parses answers with its own JSON parser,
        // which revives ISO 8601 strings into Dates.
        return parseJSON<Answer>(JSON.stringify(next(emailAnswers)));
      },
      emailOtp: async () => next(codeAnswers),
      social: async ({
        fetchOptions: _fetchOptions,
        ...body
      }: Readonly<Record<string, unknown>>) => {
        socialAsked.push(body);
        return socialAnswer;
      },
    },
    magicLink: { verify: async () => refused({ status: 400 }) },
    signOut: async () => signOutAnswer,
  },
}));

const { SignInScreen } = await import("./sign-in-screen.web");

/** Whether the Workspace's status endpoint offers Google; each test sets it. */
let googleOffered = false;
const realFetch = globalThis.fetch;
const statusFetch = (async (input: string) =>
  new Response(
    JSON.stringify({
      enabled: input.endsWith("/api/auth/google/status") && googleOffered,
    }),
    { headers: { "content-type": "application/json" } }
  )) as typeof fetch;

const googleUrl =
  "https://accounts.google.com/o/oauth2/v2/auth?client_id=deskohub&state=x";

const codesOn = (nextSignInEmailAt?: number) =>
  ok({
    status: true,
    signInCode: true,
    ...(nextSignInEmailAt !== undefined && {
      nextSignInEmailAt: new Date(nextSignInEmailAt).toISOString(),
    }),
  });

const appRequest = {
  codeChallenge: "c".repeat(43),
  state: "s".repeat(43),
  returnUri: nativeReturnUri,
  reauthenticate: false,
} as const;

const openedByApp = () => saveNativeHandoffRequest(appRequest, Date.now());

/** The app asks to confirm its account before deleting it. */
const appReauthentication = {
  ...appRequest,
  reauthenticate: true,
  loginHint: testEmailAddress("app-account"),
  purpose: "delete-account",
} as const;

/** The tree the page returns on its latest render. */
let shown: ReactNode = null;
const passkeyOption = mock(() => <View testID="passkey" />);
function Page() {
  shown = SignInScreen({ passkeyOption });
  return null;
}

/** The props of the step the page shows, which must be `component`. */
const shownStep = <Props,>(component: (props: Props) => ReactNode): Props => {
  const element = shown as ReactElement<Props>;
  expect(element.type).toBe(component as never);
  return element.props;
};

const settle = (check: () => boolean) =>
  Effect.runPromise(
    eventually(check, () => String((shown as ReactElement)?.type))
  );

const runInPage = (run: () => void) => act(async () => run());

describe("the web SignInScreen", () => {
  const { render } = clientRoot();
  // The page reads whether the Workspace offers Google as it opens; the
  // answer lands before the test goes on.
  const show = async () => {
    await render(
      <AppLocaleProvider locale="en-US">
        <Page />
      </AppLocaleProvider>
    );
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
  };

  beforeEach(() => {
    session = { status: "signed-out" };
    emailAnswers = [];
    codeAnswers = [];
    statusAnswers = [];
    statusAsked = [];
    mintAnswer = undefined;
    socialAnswer = refused({ status: 500 });
    socialAsked = [];
    startCapture = Option.none();
    returnCapture = Option.none();
    googleOffered = false;
    routedTo.length = 0;
    localStorage.clear();
    emailsSent = 0;
    emailedTo = [];
    passkeyOption.mockClear();
    clearNativeHandoffRequest();
  });
  const navigatedTo: Array<string> = [];
  let assign: ReturnType<typeof spyOn> | undefined;
  beforeEach(() => {
    globalThis.fetch = statusFetch;
    navigatedTo.length = 0;
    assign = spyOn(globalThis.location, "assign").mockImplementation(
      (url: string | URL) => {
        navigatedTo.push(String(url));
      }
    );
  });
  afterEach(async () => {
    await render(null);
    globalThis.fetch = realFetch;
    assign?.mockRestore();
    clearNativeHandoffRequest();
    if (closeWindow) window.close = closeWindow;
  });

  // The page asks about its sign-in attempts on its regular tick and at once
  // when it comes back into view; the tests bring it back.
  let closeWindow: typeof window.close | undefined;
  const closeTab = mock(() => undefined);
  beforeEach(() => {
    closeTab.mockClear();
    closeWindow = window.close;
    window.close = closeTab;
  });
  const comesBackIntoView = () =>
    runInPage(() => {
      document.dispatchEvent(new Event("visibilitychange"));
    });

  test("without the app's request it keeps its own page, passkey option included", async () => {
    await show();
    const screen = shown as ReactElement;
    expect(screen.type).toBe(Screen);
    expect(find(screen, TextField)).toBeDefined();
    expect(findAll(screen, Button).length).toBeGreaterThan(0);
    expect(passkeyOption).toHaveBeenCalled();
    expect(find(screen, AppSignInEmailStep)).toBeUndefined();
  });

  test("asks to sign out of a refused account before anything else", async () => {
    session = { status: "refused" };
    refuseSession("session-other");
    signOutAnswer = refused({ status: 503 });
    await show();
    expect((shown as ReactElement).type).toBe(RefusedSessionStep);
    expect(passkeyOption).not.toHaveBeenCalled();
    expect(emailsSent).toBe(0);

    // Once a session read finds the browser signed out, the form is back.
    session = { status: "signed-out" };
    await show();
    expect(find(shown, TextField)).toBeDefined();
    expect(refusedSession()).toBeNull();
  });

  test("opened by the app, it shows the app's email step without a passkey option", async () => {
    openedByApp();
    await show();
    shownStep(AppSignInEmailStep);
    expect(passkeyOption).not.toHaveBeenCalled();
  });

  test("the app's reauthentication confirms its account: shield, locked address, no passkey", async () => {
    saveNativeHandoffRequest(appReauthentication, Date.now());
    // The browser may hold someone else's session; the app's account wins.
    session = {
      status: "signed-in",
      user: { id: "other", email: testEmailAddress("browser") },
      signedInAt: new Date(Date.now() - 60 * 60_000),
      sessionId: "session-other",
    };
    await show();
    const step = shownStep(AppSignInEmailStep);
    expect(step.title).toBe(
      m.signin_reauthenticate_title({}, { locale: "en-US" })
    );
    expect(step.body).toBe(
      m.signin_reauthenticate_delete_account_body({}, { locale: "en-US" })
    );
    expect((step.illustration as ReactElement).type).toBe(
      ReauthenticationShield
    );
    expect(step.email).toMatchObject({
      value: appReauthentication.loginHint,
      locked: true,
    });
    expect(passkeyOption).not.toHaveBeenCalled();

    // Typing can't move the code to another address.
    await runInPage(() =>
      shownStep(AppSignInEmailStep).email.onChange(testEmailAddress("else"))
    );
    expect(shownStep(AppSignInEmailStep).email.value).toBe(
      appReauthentication.loginHint
    );
    emailAnswers.push(codesOn());
    await runInPage(() => shownStep(AppSignInEmailStep).onSubmit());
    await settle(() => (shown as ReactElement).type === AppSignInCodeStep);
    expect(emailedTo).toEqual([appReauthentication.loginHint]);

    // Starting over keeps the address locked.
    await runInPage(() => shownStep(AppSignInCodeStep).onUseDifferentEmail());
    expect(shownStep(AppSignInEmailStep).email).toMatchObject({
      value: appReauthentication.loginHint,
      locked: true,
    });
  });

  test("an ordinary sign-in from the app asks for an email without reauthentication copy", async () => {
    openedByApp();
    await show();
    const step = shownStep(AppSignInEmailStep);
    expect(step.title).toBe(m.signin_create_title({}, { locale: "en-US" }));
    expect(step.body).toBeUndefined();
    expect(step.illustration).toBeUndefined();
    expect(step.email.locked).toBe(false);
  });

  test("an invalid address shows at the field and sends nothing", async () => {
    openedByApp();
    await show();
    await runInPage(() => shownStep(AppSignInEmailStep).email.onChange("x"));
    await runInPage(() => shownStep(AppSignInEmailStep).onSubmit());
    expect(shownStep(AppSignInEmailStep).error).toBeDefined();
    expect(emailsSent).toBe(0);
    // Typing again clears the error.
    await runInPage(() => shownStep(AppSignInEmailStep).email.onChange("xy"));
    expect(shownStep(AppSignInEmailStep).error).toBeUndefined();
  });

  const toCode = async (answer: Answer = codesOn()) => {
    openedByApp();
    await show();
    emailAnswers.push(answer);
    await runInPage(() =>
      shownStep(AppSignInEmailStep).email.onChange(testEmailAddress("app"))
    );
    await runInPage(() => shownStep(AppSignInEmailStep).onSubmit());
    await settle(() => (shown as ReactElement).type === AppSignInCodeStep);
    return shownStep(AppSignInCodeStep);
  };

  test("after the email, the code step waits out the resend cooldown", async () => {
    const before = Date.now();
    const step = await toCode();
    expect(step.email).toBe(testEmailAddress("app"));
    expect(step.resendAvailableAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(step.invalid).toBe(false);
    expect(step.exhausted).toBe(false);
  });

  test("the server's later instant gates the resend", async () => {
    const serverAt = Date.now() + 5 * 60_000;
    const step = await toCode(codesOn(serverAt));
    expect(step.resendAvailableAt).toBe(serverAt);
  });

  test("a wrong code rings the boxes and offers a resend at once; the resend clears the code and confirms", async () => {
    await toCode();
    codeAnswers.push(refused({ status: 400, code: "INVALID_OTP" }));
    await runInPage(() => shownStep(AppSignInCodeStep).onCodeChange("000000"));
    await runInPage(() => shownStep(AppSignInCodeStep).onSubmit("000000"));
    await settle(() => shownStep(AppSignInCodeStep).invalid);
    const wrong = shownStep(AppSignInCodeStep);
    expect(wrong.notice?.tone).toBe("error");
    // The rejected code leaves the boxes empty for the next one.
    expect(wrong.code).toBe("");
    expect(wrong.resendAvailableAt).toBeLessThanOrEqual(Date.now());

    const before = Date.now();
    emailAnswers.push(codesOn());
    await runInPage(() => shownStep(AppSignInCodeStep).onResend());
    await settle(
      () => shownStep(AppSignInCodeStep).notice?.tone === "positive"
    );
    const resent = shownStep(AppSignInCodeStep);
    expect(resent.code).toBe("");
    expect(resent.invalid).toBe(false);
    expect(resent.resendAvailableAt).toBeGreaterThanOrEqual(before + 60_000);
    expect(emailsSent).toBe(2);
  });

  test("too many wrong codes lock the boxes; a refused new code waits for the server's instant", async () => {
    await toCode();
    codeAnswers.push(refused({ status: 403, code: "TOO_MANY_ATTEMPTS" }));
    await runInPage(() => shownStep(AppSignInCodeStep).onSubmit("000000"));
    await settle(() => shownStep(AppSignInCodeStep).exhausted);
    // The dead code leaves the boxes empty.
    expect(shownStep(AppSignInCodeStep).code).toBe("");

    const serverAt = Date.now() + 10 * 60_000;
    emailAnswers.push(
      refused({
        status: 429,
        code: "SIGN_IN_EMAIL_LIMIT_REACHED",
        nextSignInEmailAt: new Date(serverAt).toISOString(),
      })
    );
    await runInPage(() => shownStep(AppSignInCodeStep).onResend());
    await settle(
      () => shownStep(AppSignInCodeStep).resendAvailableAt === serverAt
    );
    const limited = shownStep(AppSignInCodeStep);
    expect(limited.exhausted).toBe(true);
    expect(limited.notice?.tone).toBe("error");
    expect(limited.resendAvailableAt).toBe(serverAt);
  });

  test("the server's latest instant keeps gating the resend through later tries", async () => {
    await toCode();
    codeAnswers.push(refused({ status: 400, code: "INVALID_OTP" }));
    await runInPage(() => shownStep(AppSignInCodeStep).onSubmit("000000"));
    await settle(() => shownStep(AppSignInCodeStep).invalid);

    const serverAt = Date.now() + 10 * 60_000;
    emailAnswers.push(
      refused({
        status: 429,
        code: "SIGN_IN_EMAIL_LIMIT_REACHED",
        nextSignInEmailAt: new Date(serverAt).toISOString(),
      })
    );
    await runInPage(() => shownStep(AppSignInCodeStep).onResend());
    await settle(
      () => shownStep(AppSignInCodeStep).resendAvailableAt === serverAt
    );

    // Another wrong code clears the refusal's message, not its instant.
    codeAnswers.push(refused({ status: 400, code: "INVALID_OTP" }));
    await runInPage(() => shownStep(AppSignInCodeStep).onSubmit("111111"));
    await settle(
      () =>
        shownStep(AppSignInCodeStep).invalid &&
        codeAnswers.length === 0 &&
        !shownStep(AppSignInCodeStep).checking
    );
    expect(shownStep(AppSignInCodeStep).resendAvailableAt).toBe(serverAt);
  });

  test("an email with only a link shows the link step", async () => {
    openedByApp();
    await show();
    emailAnswers.push(ok({ status: true, signInCode: false }));
    await runInPage(() =>
      shownStep(AppSignInEmailStep).email.onChange(testEmailAddress("link"))
    );
    await runInPage(() => shownStep(AppSignInEmailStep).onSubmit());
    await settle(() => (shown as ReactElement).type === AppSignInLinkStep);
    expect(shownStep(AppSignInLinkStep).email).toBe(testEmailAddress("link"));
  });

  const attempt = "a".repeat(43);
  const codeWithAttempt = () =>
    ok({ status: true, signInCode: true, signInAttempt: attempt });

  test("once the email's link signed in in the app, the page forgets the request, closes, and says so if it stays", async () => {
    await toCode(codeWithAttempt());
    statusAnswers.push(ok({ completed: true }));

    await comesBackIntoView();
    await settle(
      () => (shown as ReactElement).type === AppSignInFinishedInAppStep
    );

    expect(statusAsked).toEqual([{ attempts: [attempt] }]);
    expect(closeTab).toHaveBeenCalledTimes(1);
    expect(Option.isNone(loadNativeHandoffRequest(Date.now()))).toBe(true);
  });

  test("while the link hasn't signed in, the code step stays and its code still checks", async () => {
    await toCode(codeWithAttempt());
    await comesBackIntoView();
    await settle(() => statusAsked.length === 1);
    shownStep(AppSignInCodeStep);
    expect(closeTab).not.toHaveBeenCalled();
    expect(Option.isSome(loadNativeHandoffRequest(Date.now()))).toBe(true);

    codeAnswers.push(refused({ status: 400, code: "INVALID_OTP" }));
    await runInPage(() => shownStep(AppSignInCodeStep).onSubmit("000000"));
    await settle(() => shownStep(AppSignInCodeStep).invalid);
  });

  test("a page handing off itself stops asking, so it never closes mid hand-off", async () => {
    await toCode(codeWithAttempt());
    session = {
      status: "signed-in",
      user: { id: "user", email: testEmailAddress("app") },
      signedInAt: new Date(),
      sessionId: "session",
    };
    await show();
    let answerMint: (answer: Answer) => void = () => undefined;
    mintAnswer = new Promise((resolve) => {
      answerMint = resolve;
    });
    await runInPage(() => shownStep(AppSignInContinueStep).onContinue());
    await settle(() => shownStep(AppSignInContinueStep).continuing);

    statusAnswers.push(ok({ completed: true }));
    await comesBackIntoView();

    expect(statusAsked).toEqual([]);
    expect(closeTab).not.toHaveBeenCalled();
    expect(Option.isSome(loadNativeHandoffRequest(Date.now()))).toBe(true);
    answerMint(refused({ status: 500 }));
  });

  test("a resend asks about every email of the visit; starting over forgets them", async () => {
    await toCode(codeWithAttempt());
    const second = "b".repeat(43);
    emailAnswers.push(
      ok({ status: true, signInCode: true, signInAttempt: second })
    );
    await runInPage(() => shownStep(AppSignInCodeStep).onResend());
    await settle(
      () => shownStep(AppSignInCodeStep).notice?.tone === "positive"
    );
    await comesBackIntoView();
    await settle(() => statusAsked.length === 1);
    expect(statusAsked).toEqual([{ attempts: [attempt, second] }]);

    await runInPage(() => shownStep(AppSignInCodeStep).onUseDifferentEmail());
    await comesBackIntoView();
    expect(statusAsked.length).toBe(1);
  });

  test("a page the app didn't open never asks", async () => {
    await show();
    emailAnswers.push(codeWithAttempt());
    await runInPage(() =>
      find(shown as ReactElement, TextField)?.props.onChangeText?.(
        testEmailAddress("web")
      )
    );
    await runInPage(() => find(shown as ReactElement, Button)?.props.onPress());
    await settle(
      () =>
        find(shown as ReactElement, TextField)?.props.autoComplete ===
        "one-time-code"
    );
    await comesBackIntoView();
    expect(statusAsked).toEqual([]);
  });

  test("a fresh browser session continues as its account", async () => {
    openedByApp();
    session = {
      status: "signed-in",
      user: { id: "user", email: testEmailAddress("signed-in") },
      signedInAt: new Date(),
      sessionId: "session",
    };
    await show();
    expect(shownStep(AppSignInContinueStep).email).toBe(
      testEmailAddress("signed-in")
    );
  });

  describe("Google", () => {
    const googleButton = () => find(shown, GoogleSignInButton)?.props;
    const alert = () =>
      findAll(shown, LiveMessage).find(
        (message) => message.props.role === "alert"
      )?.props.message;
    const signedIn: AuthSessionState = {
      status: "signed-in",
      user: { id: "user", email: testEmailAddress("google") },
      signedInAt: new Date(),
      sessionId: "session",
    };

    test("its own page offers Google only once the Workspace says so", async () => {
      await show();
      await settle(() => true);
      expect(googleButton()).toBeUndefined();

      await render(null);
      googleOffered = true;
      await show();
      await settle(() => googleButton() !== undefined);
    });

    test("leaves for Google's own address, coming back to this page", async () => {
      googleOffered = true;
      socialAnswer = ok({ url: googleUrl, redirect: false });
      await show();
      await settle(() => googleButton() !== undefined);

      await runInPage(() => googleButton()?.onPress());
      await settle(() => navigatedTo.length > 0);

      expect(socialAsked).toEqual([
        {
          provider: "google",
          callbackURL: "/en-US/auth/app-google-return",
          errorCallbackURL: "/en-US/auth/app-google-return",
          disableRedirect: true,
        },
      ]);
      expect(navigatedTo).toEqual([googleUrl]);
      // The page records the attempt, so only its own return is taken.
      expect(localStorage.getItem("deskohub.google-sign-in")).toContain(
        '"returnPath":"/"'
      );
      expect(googleButton()?.busy).toBe(true);
    });

    test("refuses to leave for an address that isn't Google's", async () => {
      googleOffered = true;
      socialAnswer = ok({ url: "https://evil.example/auth", redirect: false });
      await show();
      await settle(() => googleButton() !== undefined);

      await runInPage(() => googleButton()?.onPress());
      await settle(() => alert() !== undefined);

      expect(navigatedTo).toEqual([]);
      expect(alert()).toBe(m.signin_error_google({}, { locale: "en-US" }));
      expect(googleButton()?.busy).toBe(false);
    });

    test("says BotID refused the start as for the email", async () => {
      googleOffered = true;
      socialAnswer = refused({ status: 403, code: "BOT_DETECTED" });
      await show();
      await settle(() => googleButton() !== undefined);

      await runInPage(() => googleButton()?.onPress());
      await settle(() => alert() !== undefined);

      expect(navigatedTo).toEqual([]);
      expect(alert()).toBe(m.signin_error_automated({}, { locale: "en-US" }));
    });

    test("finishes Google's return on its own page and goes where it was asked", async () => {
      returnCapture = Option.some({ kind: "signed-in", returnPath: "/passes" });
      session = signedIn;
      await show();

      await settle(() => routedTo.length > 0);

      expect(routedTo).toEqual(["/passes"]);
    });

    test("says Google was cancelled on its own page, and keeps the email step", async () => {
      googleOffered = true;
      returnCapture = Option.some({ kind: "cancelled", returnPath: "/" });
      await show();

      expect(alert()).toBe(m.signin_google_cancelled({}, { locale: "en-US" }));
      expect(find(shown, TextField)).toBeDefined();
    });

    test("opened by the app to start Google, it leaves at once", async () => {
      openedByApp();
      startCapture = Option.some("google");
      socialAnswer = ok({ url: googleUrl, redirect: false });
      await show();

      await settle(() => navigatedTo.length > 0);

      expect(navigatedTo).toEqual([googleUrl]);
      expect(shownStep(AppSignInGoogleStep).phase).toBe("leaving");
      expect(localStorage.getItem("deskohub.google-sign-in")).toContain(
        appRequest.state
      );
    });

    test("the app's reauthentication keeps to its email, whatever it asks to start", async () => {
      saveNativeHandoffRequest(appReauthentication, Date.now());
      startCapture = Option.some("google");
      await show();

      shownStep(AppSignInEmailStep);
      expect(socialAsked).toEqual([]);
    });

    test("hands Google's return to the app that opened the page", async () => {
      openedByApp();
      returnCapture = Option.some({ kind: "signed-in", returnPath: "/" });
      session = signedIn;
      mintAnswer = Promise.resolve(
        ok({ url: `${nativeReturnUri}?code=c&state=${appRequest.state}` })
      );
      await show();

      await settle(() => navigatedTo.length > 0);

      const handoff = new URL(navigatedTo[0] ?? "");
      expect(`${handoff.protocol}//${handoff.host}${handoff.pathname}`).toBe(
        nativeReturnUri
      );
      expect(handoff.searchParams.get("method")).toBe("google");
      expect(shownStep(AppSignInGoogleStep).phase).toBe("returning");
    });

    test("a Google return without a session says Google failed, on the app's page", async () => {
      openedByApp();
      returnCapture = Option.some({ kind: "signed-in", returnPath: "/" });
      await show();

      await settle(
        () => shownStep(AppSignInGoogleStep).notice?.tone === "error"
      );
      expect(shownStep(AppSignInGoogleStep).phase).toBe("waiting");
      expect(navigatedTo).toEqual([]);
    });

    test("a cancel at Google offers Google again, or email instead, on the app's page", async () => {
      openedByApp();
      returnCapture = Option.some({ kind: "cancelled", returnPath: "/" });
      await show();

      expect(shownStep(AppSignInGoogleStep).notice?.tone).toBe("info");

      await runInPage(() => shownStep(AppSignInGoogleStep).onUseEmail());
      shownStep(AppSignInEmailStep);
    });
  });
});
