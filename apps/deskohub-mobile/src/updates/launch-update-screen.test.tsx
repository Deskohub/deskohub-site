import { describe, expect, test } from "bun:test";
import { StatusBar } from "expo-status-bar";
import { AppLocaleProvider } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { LoadingIndicator } from "../ui/loading-indicator";
import { loadingIndicatorLayout } from "../ui/loading-indicator-presentation";
import {
  elementTree,
  find,
  findAll,
  flatStyle,
  textOf,
} from "../ui/testing/element-tree";
import { Text } from "../ui/text";
import { color, space } from "../ui/tokens";
import {
  LaunchUpdateScreen,
  LaunchUpdateStatus,
  splashLogoAlignment,
} from "./launch-update-screen";

const renderedScreen = (locale: "en-US" | "cs-CZ" = "en-US") =>
  elementTree(LaunchUpdateScreen, {}, (node) => (
    <AppLocaleProvider locale={locale}>{node}</AppLocaleProvider>
  ));

describe("splashLogoAlignment", () => {
  test("centres the resting splash die at the window midpoint and places status below it", () => {
    const layout = loadingIndicatorLayout("splash");
    const { translateY, statusTopOffset } = splashLogoAlignment();
    const windowHeight = 800;

    // A box of `layout.height` centred in the window starts at `windowHeight/2 - layout.height/2`.
    const boxTop = windowHeight / 2 - layout.height / 2 + translateY;
    const restingDieCenterY = boxTop + layout.dieCenterY;
    expect(restingDieCenterY).toBeCloseTo(windowHeight / 2, 6);

    // Status starts `space.xxl` below the resting die's bottom edge.
    const restingDieBottom = restingDieCenterY + layout.dieHeight / 2;
    expect(windowHeight / 2 + statusTopOffset).toBeCloseTo(
      restingDieBottom + space.xxl,
      6
    );
  });
});

describe("LaunchUpdateScreen", () => {
  test("locks the white splash-sized loading die to window centre with status anchored below", () => {
    const tree = renderedScreen("en-US");
    const views = findAll(tree, "View");
    const root = views[0];
    expect(flatStyle(root?.props.style).backgroundColor).toBe(color.navy);
    // No vertical safe-area padding on the root that would offset the logo from the splash.
    expect(flatStyle(root?.props.style).paddingTop).toBeUndefined();
    expect(flatStyle(root?.props.style).paddingBottom).toBeUndefined();

    const statusBar = find(tree, StatusBar);
    expect(statusBar?.props.style).toBe("light");

    const indicator = find(tree, LoadingIndicator);
    expect(indicator?.props).toEqual({
      size: "splash",
      tone: "white",
    });

    const { translateY, statusTopOffset } = splashLogoAlignment();
    const translated = views.find((view) => {
      const transform = flatStyle(view.props.style).transform;
      return (
        Array.isArray(transform) &&
        transform.some(
          (entry) =>
            typeof entry === "object" &&
            entry !== null &&
            "translateY" in entry &&
            entry.translateY === translateY
        )
      );
    });
    expect(translated).toBeDefined();

    const statusAnchor = views.find(
      (view) =>
        flatStyle(view.props.style).top === "50%" &&
        flatStyle(view.props.style).paddingTop === statusTopOffset
    );
    expect(statusAnchor).toBeDefined();

    const status = find(tree, Text);
    if (status === undefined) throw new Error("Expected status text.");
    expect(status.props.variant).toBe("title");
    expect(status.props.tone).toBe("inverse");
    expect(status.props.role).toBe("status");
    expect(status.props["aria-live"]).toBe("polite");
    expect(status.props.accessibilityLiveRegion).toBe("polite");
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
