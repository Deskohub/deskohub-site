import { expect, mock, test } from "bun:test";
import { act } from "react";
import { clientRoot } from "../testing/client-root";
import { requirements } from "./app-version";
import type { UpdatePrompt } from "./update-prompt";

const requests: string[] = [];
let available = false;
let failRestart = false;
mock.module("expo-application", () => ({ nativeBuildVersion: "42" }));
mock.module("../../modules/install-source", () => ({
  installingPackageName: () => null,
}));
mock.module("expo-linking", () => ({
  openURL: async () => {
    requests.push("browser");
  },
}));
mock.module("expo-updates", () => ({
  checkForUpdateAsync: async () => {
    requests.push("check");
    if (!available) throw new Error("offline");
    return { isAvailable: true };
  },
  fetchUpdateAsync: async () => {
    requests.push("download");
    return { isNew: true, manifest: { id: "new" } };
  },
  reloadAsync: async () => {
    requests.push("restart");
    if (failRestart) throw new Error("restart failed");
  },
}));
const launchUpdates = await import("expo-updates");
mock.module("./reload-source", () => ({
  launchUpdates,
  appRestart: launchUpdates,
}));
const { useUpdateActions } = await import("./use-update-actions");
const { render } = clientRoot();
let actions: ReturnType<typeof useUpdateActions>;
function Probe({
  settled,
  prompt,
}: {
  readonly settled: boolean;
  readonly prompt?: UpdatePrompt;
}) {
  actions = useUpdateActions({
    requirement: requirements.get(),
    prompt,
    ready: undefined,
    settled,
    release: undefined,
    updater: undefined,
  });
  return null;
}
test("optional retry stays attached to the accepted offer while a newer prompt arrives", async () => {
  const original = { kind: "ota-update", updateId: "original" } as const;
  await render(<Probe settled prompt={original} />);
  failRestart = true;
  await act(async () => actions.accept());
  expect(actions.activity.kind).toBe("error");
  const latest = {
    kind: "native-release",
    versionName: "2.0.0",
    versionCode: 99,
  } as const;
  await render(<Probe settled prompt={latest} />);
  expect(actions.prompt).toEqual(original);
  failRestart = false;
  await act(async () => actions.accept());
  expect(requests.splice(0)).toEqual(["restart", "restart"]);
  expect(actions.activity.kind).toBe("idle");
  expect(actions.prompt).toEqual(latest);
});
test("a required JS update waits for the launch check, stops on failure and accepts one retry at a time", async () => {
  requirements.report({
    _tag: "UpgradeRequired",
    reason: "js",
    minSupportedJsApiVersion: 2,
    minSupportedVersionCode: 0,
  });
  await render(<Probe settled={false} />);
  expect(requests).toEqual([]);
  await render(<Probe settled />);
  expect(actions.activity.kind).toBe("error");
  await render(<Probe settled />);
  expect(requests).toEqual(["check"]);
  await act(async () => actions.fallback?.());
  expect(actions.activity.kind).toBe("error");
  await act(async () => {
    actions.accept();
    actions.accept();
  });
  expect(actions.activity.kind).toBe("error");
  expect(requests).toEqual(["check", "browser", "check"]);
  failRestart = true;
  available = true;
  await act(async () => actions.accept());
  expect(requests.slice(-3)).toEqual(["check", "download", "restart"]);
  expect(actions.activity.kind).toBe("error");
  failRestart = false;
  await act(async () => actions.accept());
  expect(requests.slice(-2)).toEqual(["restart", "restart"]);
});
