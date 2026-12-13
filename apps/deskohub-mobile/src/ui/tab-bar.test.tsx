import { describe, expect, mock, test } from "bun:test";
import CalendarCheck from "lucide-react-native/icons/calendar-check";
import CircleUser from "lucide-react-native/icons/circle-user";
import House from "lucide-react-native/icons/house";
import Search from "lucide-react-native/icons/search";
import { createContext, type ReactElement, type ReactNode } from "react";
import { expoRouterStandIn } from "../testing/expo-router-stand-in";

// The bar registers its height with the toasts while the tabs have focus;
// outside a navigator the focus effect does nothing.
mock.module("expo-router", () =>
  expoRouterStandIn({ useFocusEffect: () => undefined })
);
// Bun can't load expo-router's bundled React Navigation.
mock.module("expo-router/tabs", () => ({
  BottomTabBarHeightCallbackContext: createContext<
    ((height: number) => void) | undefined
  >(undefined),
}));

const { TabBar, tabBarHeight } = await import("./tab-bar");
const { Text } = await import("./text");
const { Icon } = await import("./icon");
const { elementTree, find, findAll, flatStyle } = await import(
  "./testing/element-tree"
);
const { color } = await import("./tokens");
const { ToastProvider } = await import("./toast");

type TabBarProps = Parameters<typeof TabBar>[0];

const routes = [
  { key: "today-key", name: "today" },
  { key: "book-key", name: "book" },
  { key: "reservations-key", name: "reservations" },
  { key: "account-key", name: "account" },
];
const items = {
  account: { icon: CircleUser },
  today: { icon: House },
  book: { icon: Search },
  reservations: { icon: CalendarCheck },
};

const render = ({
  items: shown = items as TabBarProps["items"],
  index = 2,
  events = [] as Array<{ type: string; target?: string }>,
  navigated = [] as string[],
  prevent = false,
  hidden = false,
} = {}) => {
  const props = {
    state: { index, routes },
    descriptors: Object.fromEntries(
      routes.map((route) => [
        route.key,
        { options: { title: `title of ${route.name}` } },
      ])
    ),
    emitter: {
      emit: (event: { type: string; target?: string }) => {
        events.push(event);
        return { defaultPrevented: prevent };
      },
    },
    navigateToTab: (key: string) => navigated.push(key),
    insets: { top: 0, right: 0, bottom: 24, left: 0 },
    items: shown,
    hidden,
  } as unknown as TabBarProps;
  return elementTree(TabBar, props, (node) => (
    <ToastProvider>{node}</ToastProvider>
  )) as ReactElement<{ children: ReactNode; style: unknown; role: string }>;
};

type TabProps = {
  readonly role: string;
  readonly "aria-label": string;
  readonly "aria-selected": boolean;
  readonly onPress: () => void;
  readonly onLongPress: () => void;
  readonly children: (state: { pressed: boolean }) => ReactNode;
};
const tabs = (tree: ReactNode) =>
  findAll<TabProps>(tree, "Pressable").map((tab) => tab.props);
const content = (tab: TabProps, pressed = false) =>
  tab.children({ pressed }) as ReactElement<{ style: unknown }>;

describe("TabBar", () => {
  test("a hidden bar draws nothing", () => {
    expect(render({ hidden: true })).toBeNull();
  });

  test("lists the tabs in the navigator's order, each named by its title", () => {
    const tree = render();
    expect(tree.props.role).toBe("tablist");
    expect(tabs(tree).map((tab) => tab["aria-label"])).toEqual([
      "title of today",
      "title of book",
      "title of reservations",
      "title of account",
    ]);
  });

  test("pairs each icon with its visible destination", () => {
    const tree = render();
    for (const tab of tabs(tree)) {
      const shown = content(tab);
      expect(find<{ children: string }>(shown, Text)?.props.children).toBe(
        tab["aria-label"]
      );
      expect(find(shown, Icon)).toBeDefined();
    }
  });

  test("the open tab is selected and tinted; the others are muted", () => {
    const [today, , reservations] = tabs(render({ index: 2 }));
    if (today === undefined || reservations === undefined)
      throw new Error("missing tab");
    expect(reservations["aria-selected"]).toBe(true);
    expect(today["aria-selected"]).toBe(false);
    expect(flatStyle(content(reservations).props.style)).toMatchObject({
      backgroundColor: color.actionTint,
    });
    expect(
      find<Parameters<typeof Icon>[0]>(content(reservations), Icon)?.props.color
    ).toBe(color.action);
    expect(
      find<Parameters<typeof Icon>[0]>(content(today), Icon)?.props.color
    ).toBe(color.ink2);
  });

  test("a tab's dot shows only when its item asks for it, hidden from assistive tech", () => {
    const dots = (tree: ReactNode) =>
      tabs(tree).map(
        (tab) =>
          findAll<{ "aria-hidden"?: boolean }>(content(tab), "View").filter(
            (view) => view.props["aria-hidden"] === true
          ).length
      );
    expect(dots(render())).toEqual([0, 0, 0, 0]);
    expect(
      dots(
        render({
          items: { ...items, account: { icon: CircleUser, dot: true } },
        })
      )
    ).toEqual([0, 0, 0, 1]);
  });

  test("the bar reserves the bottom safe area and can grow for larger labels", () => {
    const style = flatStyle(render().props.style);
    expect(style.minHeight).toBe(tabBarHeight + 24);
    expect(style.paddingBottom).toBeGreaterThanOrEqual(24);
    expect(style.height).toBeUndefined();
  });
  test("pressing another tab announces the press, then opens it", () => {
    const events: Array<{ type: string; target?: string }> = [];
    const navigated: string[] = [];
    tabs(render({ index: 2, events, navigated }))[0]?.onPress();
    expect(events.map((event) => [event.type, event.target])).toEqual([
      ["tabPress", "today-key"],
    ]);
    expect(navigated).toEqual(["today-key"]);
  });

  test("pressing the open tab only announces it, so its stack can return to its root", () => {
    const events: Array<{ type: string; target?: string }> = [];
    const navigated: string[] = [];
    tabs(render({ index: 2, events, navigated }))[2]?.onPress();
    expect(events).toHaveLength(1);
    expect(navigated).toEqual([]);
  });

  test("a prevented press stays put; a long press is announced", () => {
    const events: Array<{ type: string; target?: string }> = [];
    const navigated: string[] = [];
    const [today] = tabs(render({ events, navigated, prevent: true }));
    today?.onPress();
    today?.onLongPress();
    expect(navigated).toEqual([]);
    expect(events.map((event) => event.type)).toEqual([
      "tabPress",
      "tabLongPress",
    ]);
  });
});
