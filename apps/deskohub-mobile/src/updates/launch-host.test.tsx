import { expect, mock, test } from "bun:test";
import { act, type ComponentProps, useEffect } from "react";
import { clientRoot } from "../testing/client-root";
import { expoRouterStandIn } from "../testing/expo-router-stand-in";
import { launchRestart } from "./launch-restart";
import type { LaunchUpdateScreen } from "./launch-update-screen";

const splashEvents: unknown[] = [];
let mounts = 0;
let overlay: ComponentProps<typeof LaunchUpdateScreen> | undefined;
mock.module("expo-router", () => ({
  ...expoRouterStandIn({}),
}));
mock.module("expo-splash-screen", () => ({
  setOptions: (options: unknown) => splashEvents.push(options),
  hide: () => splashEvents.push("hide"),
}));
mock.module("./launch-update-screen", () => ({
  LaunchUpdateScreen: (props: ComponentProps<typeof LaunchUpdateScreen>) => {
    overlay = props;
    useEffect(
      () => () => {
        overlay = undefined;
      },
      []
    );
    return null;
  },
}));
const { LaunchHost } = await import("./launch-host");
const { render } = clientRoot();
function Routes() {
  useEffect(() => {
    mounts++;
  }, []);
  return null;
}
const app = (phase: "checking" | "updating" | "done") => (
  <LaunchHost restored phase={phase}>
    <Routes />
  </LaunchHost>
);

test("a failed Expo restart releases the landed die, mounts routes once and reveals them", async () => {
  await render(app("checking"));
  expect(splashEvents).toEqual([{ duration: 0, fade: false }]);
  await render(app("updating"));
  expect(splashEvents).toEqual([{ duration: 0, fade: false }, "hide"]);
  expect(overlay?.stage).toBe("loading");
  const reload = launchRestart.wrap({
    reloadAsync: async () => {
      throw new Error("failed");
    },
  });
  let result: Promise<void> | undefined;
  await act(async () => {
    result = reload.reloadAsync().catch(() => undefined);
  });
  expect(overlay?.stage).toBe("settling");
  expect(mounts).toBe(0);
  await act(async () => {
    overlay?.onSettled();
    await result;
    await render(app("done"));
  });
  if (overlay?.stage === "settling")
    await act(async () => overlay?.onSettled());
  expect(overlay?.stage).toBe("revealing");
  expect(mounts).toBe(1);
  await act(async () => overlay?.onRevealed());
  expect(overlay).toBeUndefined();
  expect(mounts).toBe(1);
  expect(splashEvents).toEqual([{ duration: 0, fade: false }, "hide"]);
});
