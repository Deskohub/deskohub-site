import { describe, expect, test } from "bun:test";
import {
  Children,
  createElement,
  isValidElement,
  type ReactElement,
  type ReactNode,
  type RefObject,
  useContext,
} from "react";
import { renderToStaticMarkup } from "react-dom/server";
import type { LayoutChangeEvent } from "react-native";
import {
  type FieldView,
  FocusedFieldContext,
  type FocusedFieldTracker,
} from "./focused-field-scroll";
import { LoadingIndicator } from "./loading-indicator";
import {
  MastheadClearance,
  ScrollScreen,
  useScrollScreenToTop,
} from "./scroll-screen";
import { elementTree, find, findAll, flatStyle } from "./testing/element-tree";
import { color, space } from "./tokens";

describe("ScrollScreen", () => {
  test("scrolls its content back to the top on request", () => {
    let scrollToTop: (() => void) | undefined;
    const Reader = () => {
      scrollToTop = useScrollScreenToTop();
      return null;
    };
    const tree = elementTree(ScrollScreen, { children: <Reader /> });
    const scrollView = find(tree, "ScrollView");
    const scrolls: Array<unknown> = [];
    (scrollView?.props.ref as RefObject<unknown>).current = {
      scrollTo: (options: unknown) => scrolls.push(options),
    };

    // The ScrollView's content provides the request to the screen's children.
    const provider = scrollView?.props.children;
    if (!isValidElement(provider)) {
      throw new Error("ScrollScreen renders nothing inside its ScrollView");
    }
    renderToStaticMarkup(provider);
    scrollToTop?.();

    // Instantly, so the top is already in view as the screen returns.
    expect(scrolls).toEqual([{ y: 0, animated: false }]);
  });

  test("with the keyboard up, focusing the last field scrolls it whole above the footer", () => {
    let tracker: FocusedFieldTracker | undefined;
    const Field = () => {
      tracker = useContext(FocusedFieldContext);
      return null;
    };
    const tree = elementTree(ScrollScreen, { children: <Field /> });
    const scrollView = find(tree, "ScrollView");
    const scrolls: Array<unknown> = [];
    // The view is 700 tall at window y 100, scrolled to the top.
    let height = 700;
    const content = {
      measureInWindow: (done: (...frame: Array<number>) => void) =>
        done(0, 100, 412, 1400),
    };
    (scrollView?.props.ref as RefObject<unknown>).current = {
      getNativeScrollRef: () => ({
        measureInWindow: (done: (...frame: Array<number>) => void) =>
          done(0, 100, 412, height),
      }),
      getInnerViewRef: () => content,
      scrollTo: (options: unknown) => scrolls.push(options),
    };
    const resize = scrollView?.props.onLayout as (
      event: LayoutChangeEvent
    ) => void;
    const layout = (next: number) => {
      height = next;
      resize({
        nativeEvent: { layout: { x: 0, y: 0, width: 412, height: next } },
      } as LayoutChangeEvent);
    };

    // The screen's fields reach the tracker through the context around it.
    const [provider] = Children.toArray(
      (tree as ReactElement<{ children: ReactNode }>).props.children
    );
    if (!isValidElement(provider)) {
      throw new Error("ScrollScreen renders nothing");
    }
    renderToStaticMarkup(provider);
    layout(700);
    // The keyboard is up: the footer above it leaves the view 400 tall.
    layout(400);
    const phone: FieldView = {
      measureInWindow: () => undefined,
      measureLayout: (_content, done) => done(16, 500, 380, 110),
    };
    tracker?.focused(phone);

    // It ends at 610; 16 clear of the footer makes 626, so 226 down.
    expect(scrolls).toEqual([{ y: 226, animated: true }]);
  });

  test("a scroll request outside a ScrollScreen does nothing", () => {
    let scrollToTop: (() => void) | undefined;
    elementTree(() => {
      scrollToTop = useScrollScreenToTop();
      return null;
    }, {});
    expect(() => scrollToTop?.()).not.toThrow();
  });

  test("content sits on the screen gutter", () => {
    const content = findAll(
      elementTree(ScrollScreen, { children: createElement("Content") }),
      "View"
    ).find((view) =>
      Children.toArray(view.props.children).some(
        (child) => isValidElement(child) && child.type === "Content"
      )
    );
    expect(flatStyle(content?.props.style)).toMatchObject({
      paddingHorizontal: space.gutter,
    });
  });

  test.each([true, false])(
    "the masthead stays above the scroll viewport (overlap %s)",
    (overlap) => {
      const tree = elementTree(ScrollScreen, {
        masthead: createElement("Masthead"),
        overlap,
        children: createElement("Content"),
      });
      const [header, body] = Children.toArray(
        (tree as ReactElement<{ children: ReactNode }>).props.children
      );
      expect(find(header, "Masthead")).toBeDefined();
      const scroll = find(body, "ScrollView");
      expect(find(scroll, "Masthead")).toBeUndefined();
      expect(find(scroll, "Content")).toBeDefined();
      expect(scroll?.props.contentInsetAdjustmentBehavior).toBe("never");
      const views = findAll(scroll, "View");
      const band = views.find((view) => view.props["aria-hidden"]);
      if (overlap) {
        expect(flatStyle(band?.props.style)).toMatchObject({
          backgroundColor: color.navy,
          height: 40,
          position: "absolute",
          top: 0,
        });
      } else {
        expect(band).toBeUndefined();
      }
      const content = views.find(
        (view) =>
          isValidElement(view.props.children) &&
          view.props.children.type === "Content"
      );
      expect(flatStyle(content?.props.style)).toMatchObject({
        paddingTop: overlap ? 0 : space.lg,
      });
    }
  );

  test("a full-width banner scrolls beneath the stack header", () => {
    const tree = elementTree(ScrollScreen, {
      banner: createElement("Banner"),
      children: createElement("Content"),
    });
    const scroll = find(tree, "ScrollView");
    expect(find(scroll, "Banner")).toBeDefined();
    expect(find(scroll, "Content")).toBeDefined();
  });

  test("pull-to-refresh keeps the gesture but hides the native spinner", () => {
    const refresh = find(
      elementTree(ScrollScreen, {
        children: null,
        onRefresh: () => undefined,
      }),
      "ScrollView"
    )?.props.refreshControl as ReactElement<Record<string, unknown>>;
    expect(refresh.props).toMatchObject({
      tintColor: "transparent",
      colors: ["transparent"],
      progressBackgroundColor: "transparent",
    });
  });

  test("the shared loading indicator shows at the top only while refreshing", () => {
    const indicator = (refreshing: boolean) =>
      find(
        elementTree(ScrollScreen, {
          children: null,
          refreshing,
          onRefresh: () => undefined,
        }),
        LoadingIndicator
      );
    expect(indicator(true)?.props).toMatchObject({ size: "inline" });
    expect(indicator(false)).toBeUndefined();
  });

  test("a masthead clearance moves content past the 40 overlap, less the column gap", () => {
    const clearance = elementTree(MastheadClearance, {}) as {
      props: { style: unknown; "aria-hidden": boolean };
    };
    expect(clearance.props["aria-hidden"]).toBe(true);
    expect(flatStyle(clearance.props.style).height).toBe(40 - space.md);
  });
});
