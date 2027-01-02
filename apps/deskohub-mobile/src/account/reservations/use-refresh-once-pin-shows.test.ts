import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  expect,
  jest,
  mock,
  spyOn,
  test,
} from "bun:test";
import { act, createContext, createElement, use, useEffect } from "react";
import { AppState, type AppStateStatus } from "react-native";
import { clientRoot } from "../../testing/client-root";
import { expoRouterStandIn } from "../../testing/expo-router-stand-in";

const Focused = createContext(true);
mock.module("expo-router", () =>
  expoRouterStandIn({
    useFocusEffect: (effect: () => () => void) => {
      const isFocused = use(Focused);
      useEffect(() => {
        if (isFocused) return effect();
      }, [effect, isFocused]);
    },
  })
);
const { useRefreshOncePinShows } = await import("./use-refresh-once-pin-shows");

const root = clientRoot();
const now = new Date("2026-06-19T21:59:00Z");
const shownAt = now.getTime() + 60_000;
const refresh = mock();
let changeAppState: (state: AppStateStatus) => void = () => undefined;

const Screen = () => {
  useRefreshOncePinShows(shownAt, refresh);
  return null;
};
const show = (isFocused: boolean) =>
  root.render(
    createElement(Focused.Provider, { value: isFocused }, createElement(Screen))
  );

beforeAll(() => {
  spyOn(AppState, "addEventListener").mockImplementation((_type, listener) => {
    changeAppState = listener as (state: AppStateStatus) => void;
    return { remove: () => undefined } as never;
  });
});

beforeEach(async () => {
  await root.render(null);
  jest.useFakeTimers({ now });
  refresh.mockClear();
});

afterEach(() => {
  jest.useRealTimers();
});

afterAll(() => {
  mock.restore();
});

test("asks when the PIN shows, then ever more rarely until the screen goes", async () => {
  await show(true);
  act(() => jest.advanceTimersByTime(59_999));
  expect(refresh).not.toHaveBeenCalled();

  act(() => jest.advanceTimersByTime(1));
  expect(refresh).toHaveBeenCalledTimes(1);
  const askedAfter: number[] = [];
  for (let minute = 1; minute <= 45; minute += 1) {
    const before = refresh.mock.calls.length;
    act(() => jest.advanceTimersByTime(60_000));
    if (refresh.mock.calls.length > before) askedAfter.push(minute);
  }
  expect(askedAfter).toEqual([1, 3, 7, 15, 30, 45]);
});

test("a phone whose clock is ahead doesn't ask at once for what it was just told", async () => {
  // Told that the PIN shows in two minutes, by a clock three minutes ahead.
  jest.setSystemTime(shownAt + 60_000);
  await show(true);
  act(() => jest.advanceTimersByTime(59_999));
  act(() => changeAppState("active"));
  await show(false);
  await show(true);
  expect(refresh).not.toHaveBeenCalled();

  // One early question in the two minutes, and the PIN a minute after them.
  act(() => jest.advanceTimersByTime(60_001));
  expect(refresh).toHaveBeenCalledTimes(1);
  act(() => jest.advanceTimersByTime(60_000));
  expect(refresh).toHaveBeenCalledTimes(2);
});

test("a clock put right asks when the PIN shows", async () => {
  jest.setSystemTime(shownAt + 600_000);
  await show(true);
  jest.setSystemTime(shownAt - 1000);
  act(() => changeAppState("active"));
  expect(refresh).not.toHaveBeenCalled();

  act(() => jest.advanceTimersByTime(1000));
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("asks at once on coming back from another screen after the PIN shows", async () => {
  await show(true);
  await show(false);
  act(() => jest.advanceTimersByTime(120_000));
  expect(refresh).not.toHaveBeenCalled();

  await show(true);
  expect(refresh).toHaveBeenCalledTimes(1);
});

test("asks on waking only once the PIN shows", async () => {
  await show(true);
  act(() => changeAppState("active"));
  expect(refresh).not.toHaveBeenCalled();

  jest.setSystemTime(shownAt);
  act(() => changeAppState("active"));
  expect(refresh).toHaveBeenCalledTimes(1);
});
