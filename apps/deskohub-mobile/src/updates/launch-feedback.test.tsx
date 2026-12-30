import {
  afterEach,
  beforeEach,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";
import { Effect } from "effect";
import LottieView from "lottie-react-native";
import {
  act,
  type ComponentProps,
  type ReactNode,
  useEffect,
  useState,
} from "react";
import { AccessibilityInfo } from "react-native";
import { AppLocaleProvider } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { clientRoot } from "../testing/client-root";
import { expoRouterStandIn } from "../testing/expo-router-stand-in";
import { requirements } from "./app-version";
import { captionFadeMs, launchFeedbackDelayMs } from "./launch-flow";
import { createLaunchRestart } from "./launch-restart";
import { type OtaUpdateSource, sharedOtaRequests } from "./ota-update";
import { pendingUpdate } from "./pending-update";
import { oneAtATime } from "./testing/one-at-a-time";

// The real launch check, flow, screen and die on fake clocks. Only Expo, the
// network and the native reveal player are stand-ins.
type CheckResult = Awaited<ReturnType<OtaUpdateSource["checkForUpdateAsync"]>>;
type FetchResult = Awaited<ReturnType<OtaUpdateSource["fetchUpdateAsync"]>>;
const none = { isAvailable: false } as unknown as CheckResult;
const available = { isAvailable: true } as unknown as CheckResult;
const downloaded = {
  isNew: true,
  manifest: { id: "new" },
} as unknown as FetchResult;

const calls: string[] = [];
let check = Promise.withResolvers<CheckResult>();
let download = Promise.withResolvers<FetchResult>();
let config = Promise.withResolvers<void>();
let restartCount = 0;
const queued = oneAtATime();
const updates: OtaUpdateSource = {
  checkForUpdateAsync: queued(() => {
    calls.push("check");
    return check.promise;
  }),
  fetchUpdateAsync: queued(() => {
    calls.push("fetch");
    return download.promise;
  }),
};
const restart = createLaunchRestart();
mock.module("./launch-restart", () => ({ launchRestart: restart }));
mock.module("./reload-source", () => ({
  launchUpdates: {
    ...sharedOtaRequests(updates),
    isEmbeddedLaunch: false,
    ...restart.wrap({
      reloadAsync: async () => {
        calls.push("reload");
        throw new Error("Cannot restart");
      },
    }),
  },
}));
mock.module("expo-updates", () => ({
  isEnabled: true,
  checkAutomatically: "ON_ERROR_RECOVERY",
  useUpdates: () => ({ restartCount }),
}));
mock.module("./android-version", () => ({ androidVersion: "42" }));
mock.module("./app-version", () => ({
  requirements,
  checkCompatibility: () =>
    Effect.promise(() => config.promise).pipe(
      Effect.timeout("5 seconds"),
      Effect.ignore
    ),
}));
mock.module("expo-router", () => ({ ...expoRouterStandIn({}) }));
mock.module("expo-splash-screen", () => ({
  setOptions: () => undefined,
  hide: () => calls.push("hide"),
}));
const { useLaunchUpdate } = await import("./use-launch-update");
const { LaunchHost } = await import("./launch-host");
const { UpdateOfferContext } = await import("./update-offer");
const { render, container } = clientRoot();

let player: ComponentProps<typeof LottieView> | undefined;
let restore: () => void = () => undefined;
let setOffer: (offer: {
  readonly requirement: "js" | "native";
  readonly kind: "working";
}) => void;
let mounts = 0;

function Routes() {
  useEffect(() => {
    mounts++;
  }, []);
  return "routes";
}
function Offer({ children }: { readonly children: ReactNode }) {
  const [offer, set] = useState<Parameters<typeof setOffer>[0]>();
  setOffer = set;
  return (
    <UpdateOfferContext
      value={{
        requirement: offer?.requirement,
        activity: { kind: offer?.kind ?? "idle" },
        prompt: undefined,
        accept: () => undefined,
        dismiss: () => undefined,
        hostedByScreen: false,
        host: () => undefined,
      }}
    >
      {children}
    </UpdateOfferContext>
  );
}
function App() {
  const { phase } = useLaunchUpdate();
  const [restored, setRestored] = useState(false);
  restore = () => setRestored(true);
  return (
    <AppLocaleProvider locale="en-US">
      <Offer>
        <LaunchHost phase={phase} restored={restored}>
          <Routes />
        </LaunchHost>
      </Offer>
    </AppLocaleProvider>
  );
}

const pass = (ms: number) =>
  act(async () => {
    // In small steps, so chained timers and promises settle in order.
    for (let left = ms; left > 0; left -= 50) {
      jest.advanceTimersByTime(Math.min(50, left));
      for (let turn = 0; turn < 10; turn++) await Promise.resolve();
    }
  });
const settle = (work: () => void) =>
  act(async () => {
    work();
    for (let turn = 0; turn < 60; turn++) await Promise.resolve();
  });
const shown = () => container().textContent;
const preparing = m.launch_preparing({}, { locale: "en-US" });
const updating = m.update_launching({}, { locale: "en-US" });
const revealing = () => player !== undefined;

const reportError = console.error;
beforeEach(() => {
  // React DOM warns about the native elements' stand-in names and props.
  spyOn(console, "error").mockImplementation((...args) => {
    if (
      !/incorrect casing|is unrecognized in|does not recognize the|non-boolean attribute/.test(
        String(args[0])
      )
    )
      reportError(...args);
  });
  jest.useFakeTimers();
  // The die's frames follow the fake clock too.
  spyOn(globalThis, "requestAnimationFrame").mockImplementation((frame) =>
    Number(setTimeout(() => frame(performance.now()), 16))
  );
  spyOn(globalThis, "cancelAnimationFrame").mockImplementation((id) =>
    clearTimeout(id)
  );
  spyOn(LottieView.prototype, "render").mockImplementation(function (
    this: LottieView
  ) {
    player = this.props;
    return null;
  });
});
afterEach(async () => {
  await render(null);
  // Expo's own requests outlive the screen; end them so the next test starts
  // its own.
  await settle(() => {
    check.resolve(none);
    download.resolve(downloaded);
  });
  jest.useRealTimers();
  mock.restore();
  calls.length = 0;
  check = Promise.withResolvers();
  download = Promise.withResolvers();
  config = Promise.withResolvers();
  restartCount = 0;
  player = undefined;
  mounts = 0;
});

test("a fast launch reveals at once and never shows the status line", async () => {
  await render(<App />);
  await pass(launchFeedbackDelayMs - 10);
  expect(calls).toEqual(["check"]);
  await settle(() => {
    check.resolve(none);
    config.resolve();
    restore();
  });
  expect(revealing()).toBeTrue();
  expect(mounts).toBe(1);
  expect(shown()).toBe("routes");
  await pass(1000);
  expect(shown()).toBe("routes");
  expect(calls).toEqual(["check", "hide"]);
});

test("a slow launch shows its status within 400 ms and mounts no routes", async () => {
  expect(launchFeedbackDelayMs + captionFadeMs).toBeLessThanOrEqual(400);
  await render(<App />);
  const live = container().querySelector('[aria-live="polite"]');
  expect(live?.textContent).toBe("");
  await pass(launchFeedbackDelayMs);
  expect(calls).toEqual(["check", "hide"]);
  expect(shown()).toBe(preparing);
  // The region was mounted before its first message, so it is announced.
  expect(live?.textContent).toBe(preparing);
  expect(mounts).toBe(0);
});

test.each(["check", "config", "session"] as const)(
  "a slow %s reveals as soon as it answers, without a landing",
  async (last) => {
    await render(<App />);
    const finish = {
      check: () => check.resolve(none),
      config: () => config.resolve(),
      session: () => restore(),
    };
    await settle(() => {
      for (const work of ["check", "config", "session"] as const)
        if (work !== last) finish[work]();
    });
    // Between die landings, had it been moving.
    await pass(launchFeedbackDelayMs + 130);
    expect(shown()).toBe(preparing);
    expect(mounts).toBe(0);
    await settle(finish[last]);
    expect(revealing()).toBeTrue();
    expect(mounts).toBe(1);
  }
);

test("stalled checks open the cached app at five seconds and ignore late answers", async () => {
  await render(<App />);
  await settle(() => restore());
  await pass(4990);
  expect(mounts).toBe(0);
  await pass(10);
  expect(mounts).toBe(1);
  await settle(() => {
    check.resolve(available);
    config.resolve();
  });
  await pass(100);
  expect(calls).toEqual(["check", "hide"]);
  expect(mounts).toBe(1);
});

test("a session read outlasting every check stays covered until it answers", async () => {
  await render(<App />);
  await pass(20_000);
  expect(shown()).toBe(preparing);
  expect(mounts).toBe(0);
  await settle(() => restore());
  expect(mounts).toBe(1);
});

test("an update found late replaces the caption, and a failed download reveals", async () => {
  await render(<App />);
  await settle(() => {
    restore();
    config.resolve();
  });
  await pass(600);
  await settle(() => check.resolve(available));
  expect(shown()).toBe(updating);
  expect(calls).toEqual(["check", "hide", "fetch"]);
  await pass(300);
  await settle(() => download.reject(new Error("offline")));
  await pass(800);
  expect(revealing()).toBeTrue();
  expect(mounts).toBe(1);
});

test("a download that times out lands while the session loads, so nothing waits later", async () => {
  await render(<App />);
  await settle(() => {
    config.resolve();
    check.resolve(available);
  });
  await pass(15_010);
  expect(shown()).toBe(preparing);
  expect(mounts).toBe(0);
  await pass(810);
  await settle(() => restore());
  expect(revealing()).toBeTrue();
  expect(mounts).toBe(1);
  await settle(() => download.resolve(downloaded));
  expect(pendingUpdate.get()).toEqual({
    ready: { kind: "update", updateId: "new" },
    restartDue: false,
  });
  expect(calls).not.toContain("reload");
});

test("a failed restart waits for the session without claiming to update", async () => {
  await render(<App />);
  await settle(() => {
    config.resolve();
    check.resolve(available);
  });
  await pass(400);
  await settle(() => download.resolve(downloaded));
  await pass(1600);
  expect(calls).toContain("reload");
  expect(shown()).toBe(preparing);
  expect(mounts).toBe(0);
  await pass(810);
  await settle(() => restore());
  expect(mounts).toBe(1);
});

test("a requirement found during the wait closes the launch for good", async () => {
  await render(<App />);
  await pass(400);
  await settle(() => setOffer({ requirement: "native", kind: "working" }));
  expect(shown()).toContain(m.update_required({}, { locale: "en-US" }));
  await settle(() => {
    check.resolve(none);
    config.resolve();
    restore();
  });
  await pass(2000);
  expect(mounts).toBe(0);
  expect(revealing()).toBeFalse();
});

test("after an update restart only the session read can hold the launch", async () => {
  restartCount = 1;
  await render(<App />);
  await settle(() => config.resolve());
  await pass(launchFeedbackDelayMs);
  expect(calls).toEqual(["hide"]);
  expect(shown()).toBe(preparing);
  await settle(() => restore());
  expect(mounts).toBe(1);
});

test("reduced motion shows the same status and fades straight into the app", async () => {
  spyOn(AccessibilityInfo, "isReduceMotionEnabled").mockResolvedValue(true);
  await render(<App />);
  await pass(launchFeedbackDelayMs);
  expect(shown()).toBe(preparing);
  await settle(() => {
    check.resolve(none);
    config.resolve();
    restore();
  });
  expect(mounts).toBe(1);
  await pass(300);
  expect(revealing()).toBeFalse();
  expect(shown()).toBe("routes");
  expect(container().querySelector('[aria-live="polite"]')).toBeNull();
});
