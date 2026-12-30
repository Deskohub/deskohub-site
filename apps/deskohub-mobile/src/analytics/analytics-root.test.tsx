import {
  afterAll,
  beforeAll,
  describe,
  expect,
  mock,
  spyOn,
  test,
} from "bun:test";
import { testEmailAddress } from "@deskohub/test-email";
import { Effect } from "effect";
import { act, lazy, Profiler, type ReactNode, Suspense } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { View } from "react-native";
import { nativeReturnUri } from "../auth/auth-callback";
import type { AuthSessionState } from "../auth/auth-session-state";
import { appAccountConsentCheck } from "../consent/account-consent-check";
import {
  type AnalyticsGate,
  consentAnalyticsGate,
  nativeHandoffAnalyticsGate,
} from "../consent/analytics-gate";
import { appAnalyticsConsent } from "../consent/use-analytics-consent";
import { AppLocaleProvider } from "../i18n/locale-context";
import { clientRoot } from "../testing/client-root";
import { eventually } from "../testing/eventually";
import { expoRouterStandIn } from "../testing/expo-router-stand-in";
import { ScreenCovered, ScreenShown } from "../ui/screen-shown";

let session: AuthSessionState = { status: "restoring" };
mock.module("expo-router", () => expoRouterStandIn());
mock.module("../auth/use-auth-session", () => ({
  useAuthSession: () => session,
}));
// The page's gate; the web page the native app opened replaces it.
let pageGate: AnalyticsGate | undefined;
mock.module("../consent/app-analytics-gate", () => ({
  appAnalyticsGate: () =>
    pageGate ?? consentAnalyticsGate(appAnalyticsConsent()),
}));

// The prompt stands in as one host element, since its buttons draw nothing
// React DOM accepts; the latest one keeps its dismiss handler.
let dismissPrompt: (() => void) | undefined;
mock.module("../consent/consent-prompt", () => ({
  ConsentPrompt: ({ onDismiss }: { readonly onDismiss: () => void }) => {
    dismissPrompt = onDismiss;
    return <View />;
  },
}));

const { AnalyticsRoot } = await import("./analytics-root");

const restoring: AuthSessionState = { status: "restoring" };
const signedOut: AuthSessionState = { status: "signed-out" };
const signedIn = (id: string): AuthSessionState => ({
  status: "signed-in",
  user: { id, email: testEmailAddress(id) },
  signedInAt: new Date("2026-11-10T08:00:00.000Z"),
  sessionId: "session",
});

const { render, container } = clientRoot();

/** Whether the prompt is up: the drawn screen here adds no element. */
const promptShowing = () => container().childElementCount > 0;

/** Whether each commit of the root left the prompt up, in order. */
const frames: boolean[] = [];
/** The app over a drawn screen, unless `screen` is something else. */
const app = (screen: ReactNode = <ScreenShown />) => (
  <AppLocaleProvider locale="en-US">
    <Profiler id="analytics-root" onRender={() => frames.push(promptShowing())}>
      <AnalyticsRoot>{screen}</AnalyticsRoot>
    </Profiler>
  </AppLocaleProvider>
);

// The native app, with no stored consent answer and no PostHog project, so
// no client starts.
const globals = globalThis as { __DEV__?: boolean };
const postHogKey = process.env.EXPO_PUBLIC_POSTHOG_KEY;
// React DOM warns about the React Native host names and props it renders.
const { error } = console;
const hostWarnings = spyOn(console, "error").mockImplementation((...args) => {
  if (
    !/incorrect casing|unrecognized in this browser|does not recognize the|Unknown event handler/.test(
      String(args[0])
    )
  )
    error(...args);
});
beforeAll(async () => {
  globals.__DEV__ = false;
  delete process.env.EXPO_PUBLIC_POSTHOG_KEY;
  await Effect.runPromise(
    eventually(() => appAnalyticsConsent().status() === "undecided")
  );
});
afterAll(() => {
  hostWarnings.mockRestore();
  globals.__DEV__ = false;
  if (postHogKey !== undefined)
    process.env.EXPO_PUBLIC_POSTHOG_KEY = postHogKey;
  appAccountConsentCheck.follow(undefined);
});

describe("AnalyticsRoot on the server", () => {
  test("renders in every session state", () => {
    for (const state of [restoring, signedOut, signedIn("account-a")]) {
      session = state;
      expect(() => renderToStaticMarkup(app())).not.toThrow();
    }
  });
});

describe("AnalyticsRoot's consent prompt", () => {
  /** The frames `step` commits, and whether the prompt is up after it. */
  const commits = async (step: () => Promise<void>) => {
    frames.length = 0;
    await step();
    return { frames: [...frames], showing: promptShowing() };
  };
  const renderUnder = (next: AuthSessionState) =>
    commits(async () => {
      session = next;
      await render(app());
    });
  /** The signed-in account's sync finishing, whatever its answer. */
  const settleCheck = (accountId: string) =>
    commits(() =>
      act(async () => {
        appAccountConsentCheck.settle(accountId, { kind: "undecided" });
      })
    );
  const expectNoPromptFrame = ({ frames }: { readonly frames: boolean[] }) => {
    expect(frames.length).toBeGreaterThan(0);
    expect(frames).not.toContain(true);
  };

  test("waits for a restored session's first account check", async () => {
    expectNoPromptFrame(await renderUnder(restoring));
    expectNoPromptFrame(await renderUnder(signedIn("account-a")));
    expect(await settleCheck("account-a")).toMatchObject({ showing: true });
  });

  test("asks while signed out, then waits for the next account's check", async () => {
    expect(await renderUnder(signedOut)).toMatchObject({ showing: true });
    expectNoPromptFrame(await renderUnder(signedIn("account-b")));
    expect(await settleCheck("account-b")).toMatchObject({ showing: true });
  });

  test("waits for an account signed in over a checked one", async () => {
    await renderUnder(signedIn("account-c"));
    expect(await settleCheck("account-c")).toMatchObject({ showing: true });

    expectNoPromptFrame(await renderUnder(signedIn("account-d")));
    expect(await settleCheck("account-d")).toMatchObject({ showing: true });
    expect(await renderUnder(signedOut)).toMatchObject({ showing: true });
  });

  test("stays away for the rest of the run once dismissed", async () => {
    await render(null);
    expect(await renderUnder(signedOut)).toMatchObject({ showing: true });

    const dismissed = await commits(() =>
      act(async () => {
        dismissPrompt?.();
      })
    );
    expect(dismissed).toMatchObject({ showing: false });
    expect(appAnalyticsConsent().status()).toBe("undecided");
    expectNoPromptFrame(await renderUnder(signedOut));
    await render(null);
  });
});

describe("AnalyticsRoot's consent prompt before the first screen", () => {
  test("waits for the native launch overlay to release the screen", async () => {
    session = signedOut;
    const screen = (covered: boolean) =>
      app(
        <ScreenCovered value={covered}>
          <ScreenShown />
        </ScreenCovered>
      );
    await render(screen(true));
    expect(promptShowing()).toBe(false);
    await render(screen(false));
    expect(promptShowing()).toBe(true);
    await render(null);
  });

  test("shows with a lazily loaded route's screen, never before it", async () => {
    const loading = Promise.withResolvers<{ default: () => ReactNode }>();
    const Route = lazy(() => loading.promise);
    const drawn: { readonly prompt: boolean; readonly screen: boolean }[] = [];
    const observer = new MutationObserver(() =>
      drawn.push({
        prompt: container().querySelector("main ~ *") !== null,
        screen: container().querySelector("main") !== null,
      })
    );
    session = signedOut;
    await render(
      app(
        <Suspense fallback={null}>
          <Route />
        </Suspense>
      )
    );
    expect(promptShowing()).toBe(false);

    observer.observe(container(), { childList: true, subtree: true });
    await act(async () =>
      loading.resolve({
        default: () => (
          <main>
            <ScreenShown />
          </main>
        ),
      })
    );
    await new Promise((resolve) => setTimeout(resolve));
    observer.disconnect();
    // One delivery: the screen and its prompt land in the same frame.
    expect(drawn).toEqual([{ prompt: true, screen: true }]);
    await render(null);
  });

  test("waits through a route that only redirects, and between two screens", async () => {
    session = signedOut;
    await render(app(null));
    expect(promptShowing()).toBe(false);
    await render(app());
    expect(promptShowing()).toBe(true);
    await render(app(null));
    expect(promptShowing()).toBe(false);
    await render(null);
  });
});

describe("AnalyticsRoot on the page the native app opened", () => {
  test("never asks, even without the app's answer", async () => {
    pageGate = nativeHandoffAnalyticsGate(appAnalyticsConsent(), {
      codeChallenge: "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
      state: "dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk",
      returnUri: nativeReturnUri,
      reauthenticate: false,
    });
    try {
      session = signedOut;
      frames.length = 0;
      await render(app());
      expect(appAnalyticsConsent().status()).toBe("undecided");
      expect(frames.length).toBeGreaterThan(0);
      expect(frames).not.toContain(true);
      expect(promptShowing()).toBe(false);
    } finally {
      pageGate = undefined;
    }
  });
});
