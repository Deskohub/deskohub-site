import {
  afterEach,
  beforeEach,
  expect,
  jest,
  type Mock,
  spyOn,
  test,
} from "bun:test";
import { act } from "react";
import { AccessibilityInfo, Animated } from "react-native";
import { clientRoot } from "../testing/client-root";
import { LaunchMotion, type LaunchMotionPhase } from "./launch-motion";

/** The longest the launch overlay may keep the ready app from its first tap. */
const interactionBudgetMs = 250;
const displayFrameMs = 1000 / 60;

const { render, container } = clientRoot();

/** How the native side answers a fade: on time, cut short, or never. */
type Playback = "completes" | "cut short" | "silent";
let playback: Playback;
let stopped: number;
let revealedAt: number[];
let now: number;
let timing: Mock<typeof Animated.timing>;
let setOpacity: Mock<Animated.Value["setValue"]>;
let restoreFrames: () => void;

/** Lets time pass a millisecond at a time, so handovers are timed exactly. */
const pass = (ms: number) =>
  act(async () => {
    for (let elapsed = 0; elapsed < ms; elapsed++) {
      now++;
      jest.advanceTimersByTime(1);
    }
  });
const show = (phase: LaunchMotionPhase) =>
  render(
    <LaunchMotion phase={phase} onRevealed={() => revealedAt.push(now)} />
  );
const fadeConfig = () => timing.mock.calls[0]![1];

beforeEach(() => {
  playback = "completes";
  stopped = 0;
  revealedAt = [];
  now = 0;
  jest.useFakeTimers();
  const { requestAnimationFrame, cancelAnimationFrame } = globalThis;
  globalThis.requestAnimationFrame = (callback) =>
    setTimeout(() => callback(now), displayFrameMs) as unknown as number;
  globalThis.cancelAnimationFrame = (request) => clearTimeout(request);
  restoreFrames = () => {
    Object.assign(globalThis, { requestAnimationFrame, cancelAnimationFrame });
  };
  setOpacity = spyOn(Animated.Value.prototype, "setValue");
  timing = spyOn(Animated, "timing").mockImplementation((_value, config) => {
    let done: Parameters<Animated.CompositeAnimation["start"]>[0];
    return {
      start: (callback) => {
        done = callback;
        if (playback === "silent") return;
        const finished = playback === "completes";
        setTimeout(
          () => done?.({ finished }),
          finished ? config.duration : displayFrameMs
        );
      },
      // Like React Native, stopping reports an unfinished animation.
      stop: () => {
        stopped++;
        done?.({ finished: false });
      },
      reset: () => undefined,
    };
  });
});
afterEach(async () => {
  await render(null);
  timing.mockRestore();
  setOpacity.mockRestore();
  restoreFrames();
  jest.useRealTimers();
});

test("hands over the app within the budget, once, after the whole fade", async () => {
  await show("rest");
  expect(timing).not.toHaveBeenCalled();
  await show("revealing");
  await pass(1000);

  expect(timing).toHaveBeenCalledTimes(1);
  expect(fadeConfig()).toMatchObject({ toValue: 0, useNativeDriver: true });
  expect(revealedAt).toHaveLength(1);
  expect(revealedAt[0]).toBeGreaterThanOrEqual(fadeConfig().duration!);
  expect(revealedAt[0]).toBeLessThanOrEqual(interactionBudgetMs);
});

test("leaves the overlay whole until the native splash has been hidden", async () => {
  await show("revealing");
  expect(timing).not.toHaveBeenCalled();
  await pass(Math.ceil(displayFrameMs) + 1);
  expect(timing).toHaveBeenCalledTimes(1);
});

test("fades evenly, without a jump between display frames", async () => {
  await show("revealing");
  await pass(50);
  const { duration, easing } = fadeConfig();
  const faded = (ms: number) => easing!(Math.min(ms / duration!, 1));
  expect(faded(0)).toBe(0);
  expect(faded(duration!)).toBe(1);
  const steps = Array.from(
    { length: Math.ceil(duration! / displayFrameMs) },
    (_, frame) =>
      faded((frame + 1) * displayFrameMs) - faded(frame * displayFrameMs)
  );
  expect(Math.min(...steps)).toBeGreaterThanOrEqual(0);
  expect(Math.max(...steps)).toBeLessThan(0.15);
});

test.each(["silent", "cut short"] as const)(
  "hands over the app within the budget when the fade is %s",
  async (failure) => {
    playback = failure;
    await show("revealing");
    await pass(1000);
    expect(revealedAt).toHaveLength(1);
    expect(revealedAt[0]).toBeLessThanOrEqual(interactionBudgetMs);
  }
);

test("hands over the app within the budget when no frame is ever drawn", async () => {
  globalThis.requestAnimationFrame = () => 0;
  await show("revealing");
  await pass(1000);
  expect(timing).not.toHaveBeenCalled();
  expect(revealedAt).toHaveLength(1);
  expect(revealedAt[0]).toBeLessThanOrEqual(interactionBudgetMs);
});

test("a required update mid-reveal covers the app again and keeps it covered", async () => {
  await show("revealing");
  await pass(100);
  setOpacity.mockClear();
  await show("loading");
  await pass(1000);
  expect(stopped).toBe(1);
  expect(setOpacity.mock.calls).toEqual([[1]]);
  expect(revealedAt).toEqual([]);
});

test("a rerender mid-reveal neither restarts the fade nor extends the budget", async () => {
  await show("revealing");
  await pass(100);
  await show("revealing");
  await pass(1000);
  expect(timing).toHaveBeenCalledTimes(1);
  expect(revealedAt).toHaveLength(1);
  expect(revealedAt[0]).toBeLessThanOrEqual(interactionBudgetMs);
});

test.each([
  ["reduced", async (): Promise<boolean> => true, false],
  [
    "not yet known",
    (): Promise<boolean> => new Promise(() => undefined),
    false,
  ],
  ["not reduced", async (): Promise<boolean> => false, true],
] as const)(
  "with motion %s, reveals on budget and swells the die only when allowed",
  async (_, preference, swells) => {
    const query = spyOn(
      AccessibilityInfo,
      "isReduceMotionEnabled"
    ).mockImplementation(preference);
    const interpolate = spyOn(Animated.Value.prototype, "interpolate");
    try {
      await show("revealing");
      await pass(1000);
      expect(interpolate.mock.lastCall![0].outputRange[0] !== 1).toBe(swells);
      expect(revealedAt).toHaveLength(1);
      expect(revealedAt[0]).toBeLessThanOrEqual(interactionBudgetMs);
    } finally {
      query.mockRestore();
      interpolate.mockRestore();
    }
  }
);

test("stays out of the way of touches and screen readers", async () => {
  await show("revealing");
  const overlay = container().firstElementChild!;
  expect(overlay.getAttribute("pointer-events")).toBe("none");
  expect(overlay.getAttribute("importantforaccessibility")).toBe(
    "no-hide-descendants"
  );
});
