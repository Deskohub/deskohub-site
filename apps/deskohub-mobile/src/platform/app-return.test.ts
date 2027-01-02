import { afterEach, expect, mock, spyOn, test } from "bun:test";
import { AppState, Platform } from "react-native";
import { onAppReturn } from "./app-return";

const platform = Platform.OS;
const browserWindow = globalThis.window;
afterEach(() => {
  Platform.OS = platform;
  globalThis.window = browserWindow;
  mock.restore();
});

test("calls back when the app comes to the foreground, until cleaned up", () => {
  let change: ((state: "active" | "background") => void) | undefined;
  const remove = mock(() => undefined);
  spyOn(AppState, "addEventListener").mockImplementation(((
    _: string,
    listener: typeof change
  ) => {
    change = listener;
    return { remove };
  }) as never);
  const returned = mock(() => undefined);
  const stop = onAppReturn(returned);

  change?.("background");
  expect(returned).toHaveBeenCalledTimes(0);
  change?.("active");
  expect(returned).toHaveBeenCalledTimes(1);
  stop();
  expect(remove).toHaveBeenCalledTimes(1);
});

test("a browser window gaining focus counts as coming back", () => {
  Platform.OS = "web";
  const browser = new EventTarget();
  globalThis.window = browser as unknown as typeof globalThis.window;
  spyOn(AppState, "addEventListener").mockImplementation((() => ({
    remove: () => undefined,
  })) as never);
  const returned = mock(() => undefined);
  const stop = onAppReturn(returned);

  browser.dispatchEvent(new Event("focus"));
  expect(returned).toHaveBeenCalledTimes(1);
  stop();
  browser.dispatchEvent(new Event("focus"));
  expect(returned).toHaveBeenCalledTimes(1);
});
