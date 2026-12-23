import { expect, mock, spyOn, test } from "bun:test";
import { Layer } from "effect";
import { act } from "react";
import { AppState, type AppStateStatus } from "react-native";
import type { AppStateSource } from "../platform/app-foreground";
import { clientRoot } from "../testing/client-root";
import { type OtaUpdateSource, sharedOtaRequests } from "./ota-update";
import { oneAtATime } from "./testing/one-at-a-time";

const download = Promise.withResolvers<void>();
const queued = oneAtATime();
const launchUpdates = {
  ...sharedOtaRequests({
    checkForUpdateAsync: queued(async () => ({
      isAvailable: true,
      manifest: { id: "a" },
    })),
    fetchUpdateAsync: queued(async () => {
      await download.promise;
      return { isNew: true, manifest: { id: "a" } };
    }),
  } as unknown as OtaUpdateSource),
  reloadAsync: async () => undefined,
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
// The process has restarted into an update before, so opening the app again
// runs no start-up check that would cover the prompt.
mock.module("expo-updates", () => ({
  isEnabled: true,
  updateId: "running",
  isEmbeddedLaunch: false,
  checkAutomatically: "ON_ERROR_RECOVERY",
  useUpdates: () => ({ restartCount: 1 }),
}));
mock.module("./android-version", () => ({ androidVersion: undefined }));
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
const { useLaunchUpdate } = await import("./use-launch-update");
const { useUpdatePrompt } = await import("./use-update-prompt");
const { render } = clientRoot();
let offer: ReturnType<typeof useUpdatePrompt>;
function Probe() {
  offer = useUpdatePrompt(useLaunchUpdate().settled);
  return null;
}

test("a return check from an earlier opening doesn't prompt the next one", async () => {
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
  let now = Date.now();
  spyOn(Date, "now").mockImplementation(() => now);
  const returnToApp = async () => {
    now += 15 * 60 * 1000;
    await act(async () => {
      for (const listener of listeners) listener("active");
      await Bun.sleep(25);
    });
  };

  await render(<Probe />);
  await returnToApp();
  await render(null);
  await render(<Probe />);
  await act(async () => {
    download.resolve();
    await Bun.sleep(25);
  });
  expect(offer.prompt).toBeUndefined();

  await returnToApp();
  expect(offer.prompt).toEqual({ kind: "ota-update", updateId: "a" });
});
