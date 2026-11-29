import { describe, expect, test } from "bun:test";
import { StatusBar } from "expo-status-bar";
import { AppLocaleProvider } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { LoadingIndicator } from "../ui/loading-indicator";
import {
  elementTree,
  find,
  flatStyle,
  textOf,
} from "../ui/testing/element-tree";
import { Text } from "../ui/text";
import { color } from "../ui/tokens";
import { LaunchUpdateScreen, LaunchUpdateStatus } from "./launch-update-screen";

const renderedScreen = (locale: "en-US" | "cs-CZ" = "en-US") =>
  elementTree(LaunchUpdateScreen, {}, (node) => (
    <AppLocaleProvider locale={locale}>{node}</AppLocaleProvider>
  ));

describe("LaunchUpdateScreen", () => {
  test("draws the splash navy surface, light status bar, and localized updating status", () => {
    const tree = renderedScreen("en-US");
    const root = find(tree, "View");
    expect(flatStyle(root?.props.style).backgroundColor).toBe(color.navy);

    const statusBar = find(tree, StatusBar);
    expect(statusBar?.props.style).toBe("light");

    const content = find(tree, LaunchUpdateStatus);
    expect(content?.props.message).toBe(
      m.update_launching({}, { locale: "en-US" })
    );
  });

  test("localizes the updating status for the active locale", () => {
    const tree = renderedScreen("cs-CZ");
    expect(find(tree, LaunchUpdateStatus)?.props.message).toBe(
      m.update_launching({}, { locale: "cs-CZ" })
    );
  });
});

describe("LaunchUpdateStatus", () => {
  test("pairs the animated white logo die with an inverse polite status line", () => {
    const message = m.update_launching({}, { locale: "en-US" });
    const tree = elementTree(LaunchUpdateStatus, { message });

    const indicator = find(tree, LoadingIndicator);
    expect(indicator?.props).toEqual({
      size: "screen",
      tone: "white",
    });

    const status = find(tree, Text);
    if (status === undefined) throw new Error("Expected status text.");
    expect(status.props.variant).toBe("title");
    expect(status.props.tone).toBe("inverse");
    expect(status.props.role).toBe("status");
    expect(status.props["aria-live"]).toBe("polite");
    expect(status.props.accessibilityLiveRegion).toBe("polite");
    expect(textOf(status)).toBe(message);
  });
});
