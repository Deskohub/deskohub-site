import { describe, expect, mock, test } from "bun:test";

mock.module("../ui/launch-motion", () => ({ LaunchMotion: () => null }));

import { StatusBar } from "expo-status-bar";
import { ScrollView } from "react-native";
import { AppLocaleProvider } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { LoadingIndicator } from "../ui/loading-indicator";
import { loadingIndicatorLayout } from "../ui/loading-indicator-presentation";
import {
  elementTree,
  find,
  findAll,
  flatStyle,
  hostTree,
  textOf,
} from "../ui/testing/element-tree";
import { Text } from "../ui/text";
import { space } from "../ui/tokens";
import { UpdateFeedback } from "./update-status";

const { LaunchMotion } = await import("../ui/launch-motion");
const { LaunchUpdateScreen, LaunchUpdateStatus } = await import(
  "./launch-update-screen"
);

const renderedScreen = (
  locale: "en-US" | "cs-CZ" = "en-US",
  stage: "pending" | "waiting" | "loading" | "landing" | "error" = "loading"
) =>
  elementTree(
    LaunchUpdateScreen,
    {
      stage,
      offer: {
        requirement: "js",
        activity: { kind: stage === "loading" ? "working" : "error" },
        fallback: () => undefined,
        prompt: undefined,
        accept: () => undefined,
        dismiss: () => undefined,
        hostedByScreen: false,
      },
      onSettled: () => undefined,
      onRevealed: () => undefined,
    },
    (node) => <AppLocaleProvider locale={locale}>{node}</AppLocaleProvider>
  );

test("holds the splash without an update caption while restoring", () => {
  const tree = renderedScreen("en-US", "pending");
  expect(find(tree, LaunchMotion)?.props.phase).toBe("rest");
  expect(find(tree, Text)).toBeUndefined();
});

test("keeps the die still while a slow launch says what it does", () => {
  const tree = renderedScreen("en-US", "waiting");
  expect(find(tree, LaunchMotion)?.props.phase).toBe("rest");
  expect(findAll(tree, Text).map(textOf)).toEqual([
    m.launch_preparing({}, { locale: "en-US" }),
  ]);
});

test("anchors status below the resting die without displacing it", () => {
  const style = flatStyle(find(renderedScreen(), ScrollView)?.props.style);
  expect(style.top).toBe("50%");
  expect(style.marginTop).toBe(
    loadingIndicatorLayout("splash").dieHeight / 2 + space.xxl
  );
});
test("waits for landing before showing retry and browser actions on a still die", () => {
  const landing = renderedScreen("en-US", "landing");
  expect(find(landing, LaunchMotion)?.props.phase).toBe("settling");
  expect(find(landing, Text)).toBeUndefined();
  const error = renderedScreen("en-US", "error");
  expect(find(error, StatusBar)?.props.style).toBe("light");
  expect(find(error, LaunchMotion)?.props.phase).toBe("error");
  const content = hostTree(error, (node) => (
    <AppLocaleProvider locale="en-US">{node}</AppLocaleProvider>
  ));
  const text = findAll(content, "Text").map(textOf);
  expect(text).toContain(m.account_retry({}, { locale: "en-US" }));
  expect(text).toContain(m.update_browser({}, { locale: "en-US" }));
});
describe("LaunchUpdateScreen", () => {
  test("announces the loading caption on the launch overlay", () => {
    const tree = renderedScreen("en-US");
    expect(find(tree, StatusBar)?.props.style).toBe("light");
    const status = find(tree, Text);
    if (status === undefined) throw new Error("Expected status text.");
    expect(status.props.variant).toBe("title");
    expect(status.props.tone).toBe("inverse");
    // One region, mounted before the caption, announces it.
    const [region, ...others] = findAll(tree, "View").filter(
      ({ props }) => props["aria-live"] === "polite"
    );
    expect(others).toHaveLength(0);
    expect(region?.props.role).toBe("status");
    expect(region?.props.collapsable).toBe(false);
    expect(findAll(region, Text)).toHaveLength(1);
    expect(textOf(status)).toBe(m.update_launching({}, { locale: "en-US" }));
  });

  test("localizes the updating status for the active locale", () => {
    const tree = renderedScreen("cs-CZ");
    const status = find(tree, Text);
    if (status === undefined) throw new Error("Expected status text.");
    expect(textOf(status)).toBe(m.update_launching({}, { locale: "cs-CZ" }));
  });
});

describe("LaunchUpdateStatus", () => {
  test("pairs the animated white splash die with an inverse polite status line", () => {
    const message = m.update_launching({}, { locale: "en-US" });
    const tree = elementTree(LaunchUpdateStatus, { message });

    const indicator = find(tree, LoadingIndicator);
    expect(indicator?.props).toEqual({
      size: "splash",
      tone: "white",
    });

    const status = find(tree, Text);
    if (status === undefined) throw new Error("Expected status text.");
    expect(textOf(status)).toBe(message);
  });
});

describe("the required update", () => {
  const live = (kind: "idle" | "working" | "error") => {
    const tree = hostTree(
      elementTree(
        LaunchUpdateScreen,
        {
          stage: "required",
          offer: {
            requirement: "js",
            activity: { kind },
            fallback: undefined,
            prompt: undefined,
            accept: () => undefined,
            dismiss: () => undefined,
            hostedByScreen: false,
          },
          onSettled: () => undefined,
          onRevealed: () => undefined,
        },
        (node) => <AppLocaleProvider locale="en-US">{node}</AppLocaleProvider>
      ),
      (node) => <AppLocaleProvider locale="en-US">{node}</AppLocaleProvider>
    );
    return findAll(tree, "View").filter(
      ({ props }) => props["aria-live"] === "polite"
    );
  };

  test("keeps one live region mounted, so its first message is announced", () => {
    const [idle, ...others] = live("idle");
    expect(others).toHaveLength(0);
    expect(idle?.props.role).toBe("status");
    // Android drops a view that draws nothing, and the live region with it.
    expect(idle?.props.collapsable).toBe(false);
    expect(findAll(idle, "Text")).toHaveLength(0);
    for (const kind of ["working", "error"] as const) {
      const [region] = live(kind);
      expect(findAll(region, "Text")).toHaveLength(1);
    }
  });
});

test("the running app's update status is a live region on Android", () => {
  const tree = elementTree(
    UpdateFeedback,
    {
      activity: { kind: "working" },
      accept: () => undefined,
      dismiss: () => undefined,
    },
    (node) => <AppLocaleProvider locale="en-US">{node}</AppLocaleProvider>
  );
  expect(find(tree, Text)?.props.accessibilityLiveRegion).toBe("polite");
});
