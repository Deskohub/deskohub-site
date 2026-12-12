import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { Layer } from "effect";
import { act } from "react";
import { AppState, type AppStateStatus } from "react-native";
import type { AppStateSource } from "../platform/app-foreground";
import { clientRoot } from "../testing/client-root";
import { requirements } from "./app-version";
import { type OtaUpdateSource, sharedOtaRequests } from "./ota-update";

type FetchResult = Awaited<ReturnType<OtaUpdateSource["fetchUpdateAsync"]>>;
type CheckResult = Awaited<ReturnType<OtaUpdateSource["checkForUpdateAsync"]>>;
const calls: string[] = [];
let download = Promise.withResolvers<FetchResult>();
let failRestart = false;
const launchUpdates = {
  ...sharedOtaRequests({
    checkForUpdateAsync: async () => {
      calls.push("check");
      if (calls.length > 1) throw new Error("Offline after the initial check");
      return {
        isAvailable: true,
        manifest: { id: "new" },
      } as unknown as CheckResult;
    },
    fetchUpdateAsync: () => {
      calls.push("fetch");
      return download.promise;
    },
  }),
  reloadAsync: async () => {
    calls.push("reload");
    if (failRestart) throw new Error("Cannot restart");
  },
  isEmbeddedLaunch: false,
};
mock.module("expo-application", () => ({ nativeBuildVersion: "42" }));
mock.module("../../modules/install-source", () => ({
  installingPackageName: () => "com.android.vending",
}));
mock.module("expo-linking", () => ({ openURL: async () => undefined }));
mock.module("./reload-source", () => ({
  launchUpdates,
  appRestart: launchUpdates,
}));
mock.module("expo-updates", () => ({
  isEnabled: true,
  updateId: null,
  isEmbeddedLaunch: true,
  checkAutomatically: "ON_ERROR_RECOVERY",
  useUpdates: () => ({ restartCount: 0 }),
}));
mock.module("./android-version", () => ({ androidVersion: undefined }));
const { useLaunchUpdate } = await import("./use-launch-update");
mock.module("../customer-api/device-capabilities-layer", () => ({
  deviceCapabilitiesLayer: Layer.empty,
}));
mock.module("./apk-updater", () => ({ readApkUpdater: () => undefined }));
mock.module("../consent/use-analytics-consent", () => ({
  useAnalyticsConsent: () => ({ status: "accepted" }),
}));
mock.module("../analytics/events", () => ({
  trackUpdateApplied: () => undefined,
}));
const { useUpdatePrompt } = await import("./use-update-prompt");
const { render } = clientRoot();
let launch: ReturnType<typeof useLaunchUpdate>;
let offer: ReturnType<typeof useUpdatePrompt>;
function Probe({ wait = 1 }: { readonly wait?: number }) {
  launch = useLaunchUpdate(wait);
  offer = useUpdatePrompt(launch.lateReadyUpdate, launch.settled);
  return null;
}
afterEach(async () => {
  await render(null);
  calls.length = 0;
  download = Promise.withResolvers<FetchResult>();
  failRestart = false;
  mock.restore();
});

const complete = async () => {
  await act(async () => {
    download.resolve({
      isNew: true,
      manifest: { id: "new" },
    } as unknown as FetchResult);
    await download.promise;
  });
};

test("a failed launch restart does not immediately ask for another restart", async () => {
  failRestart = true;
  await render(<Probe wait={15000} />);
  await complete();
  expect(calls).toEqual(["check", "fetch", "reload"]);
  expect(launch.phase).toBe("done");
  expect(offer.prompt).toBeUndefined();
});

test("a late launch download waits for an eligible foreground check even when that check is offline", async () => {
  const listeners = new Set<(status: AppStateStatus) => void>();
  const appState: AppStateSource = AppState;
  spyOn(appState, "addEventListener").mockImplementation((_, listener) => {
    listeners.add(listener);
    return {
      remove: () => {
        listeners.delete(listener);
      },
    };
  });
  const start = Date.now();
  const clock = spyOn(Date, "now").mockReturnValue(start);
  await render(<Probe />);
  await act(async () => {
    await Bun.sleep(20);
  });
  expect(launch.phase).toBe("done");
  await complete();
  expect(launch.lateReadyUpdate).toEqual({ kind: "update", updateId: "new" });
  expect(offer.prompt).toBeUndefined();
  const resume = async () => {
    await act(async () => {
      for (const listener of listeners) listener("active");
    });
  };
  await resume();
  expect(offer.prompt).toBeUndefined();
  clock.mockReturnValue(start + 15 * 60 * 1000);
  await resume();
  expect(calls).toEqual(["check", "fetch", "check"]);
  expect(offer.prompt).toEqual({ kind: "ota-update", updateId: "new" });
});
test("a required JS update reuses a launch download after the UI timeout", async () => {
  spyOn(requirements, "get").mockReturnValue({
    _tag: "UpgradeRequired",
    reason: "js",
    minSupportedJsApiVersion: 2,
    minSupportedVersionCode: 0,
  });
  await render(<Probe />);
  await act(async () => {
    await Bun.sleep(20);
  });
  expect(launch.phase).toBe("done");
  expect(launch.settled).toBeFalse();
  expect(calls).toEqual(["check", "fetch"]);
  await complete();
  expect(launch.settled).toBeTrue();
  expect(calls).toEqual(["check", "fetch", "reload"]);
});
