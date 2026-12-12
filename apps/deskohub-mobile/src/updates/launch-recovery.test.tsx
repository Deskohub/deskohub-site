import { expect, mock, test } from "bun:test";
import { act } from "react";
import { clientRoot } from "../testing/client-root";
import { requirements } from "./app-version";
import { type OtaUpdateSource, sharedOtaRequests } from "./ota-update";

type FetchResult = Awaited<ReturnType<OtaUpdateSource["fetchUpdateAsync"]>>;
type CheckResult = Awaited<ReturnType<OtaUpdateSource["checkForUpdateAsync"]>>;
const calls: string[] = [];
const download = Promise.withResolvers<FetchResult>();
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
const { useUpdateActions } = await import("./use-update-actions");
const { render } = clientRoot();
let launch: ReturnType<typeof useLaunchUpdate>;
function Probe() {
  launch = useLaunchUpdate(1);
  useUpdateActions({
    requirement: requirements.get(),
    ready: launch.lateReadyUpdate,
    settled: launch.settled,
    prompt: undefined,
    release: undefined,
    updater: undefined,
  });
  return null;
}
test("a required JS update reuses a launch download after the UI timeout", async () => {
  requirements.report({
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
  await act(async () => {
    download.resolve({
      isNew: true,
      manifest: { id: "new" },
    } as unknown as FetchResult);
    await download.promise;
  });
  expect(launch.settled).toBeTrue();
  expect(calls).toEqual(["check", "fetch", "reload"]);
});
