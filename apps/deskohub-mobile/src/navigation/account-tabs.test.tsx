import { expect, mock, test } from "bun:test";
import { RegistryContext } from "@effect/atom-react";
import CalendarCheck from "lucide-react-native/icons/calendar-check";
import CircleUser from "lucide-react-native/icons/circle-user";
import House from "lucide-react-native/icons/house";
import Search from "lucide-react-native/icons/search";
import { createContext, type ReactElement, type ReactNode } from "react";
import { SafeAreaInsetsContext } from "react-native-safe-area-context";
import { accountAtom } from "../customer-api/customer-data-runtime";
import {
  makeCustomerDataRegistry,
  settle,
} from "../customer-api/testing/customer-data-test-registry";
import {
  fakeCustomerDataLayer,
  makeFakeDevice,
} from "../customer-api/testing/fake-customer-data";
import { FakeWorkspace } from "../customer-api/testing/fake-workspace";
import { AppLocaleProvider } from "../i18n/locale-context";
import { expoRouterStandIn } from "../testing/expo-router-stand-in";

const opened: unknown[] = [];
const TabsHost = () => null;
const TabScreen = () => null;
mock.module("expo-router", () => ({
  ...expoRouterStandIn({
    useRouter: () => ({
      navigate: (href: unknown) => opened.push(href),
      dismissTo: (href: unknown) => opened.push(href),
    }),
  }),
  Tabs: Object.assign(TabsHost, { Screen: TabScreen }),
}));
mock.module("expo-router/react-navigation", () => ({
  getFocusedRouteNameFromRoute: () => undefined,
  getHeaderTitle: () => "",
}));
mock.module("expo-router/tabs", () => ({
  BottomTabBarHeightCallbackContext: createContext(undefined),
}));

const { NavigationRail } = await import("./navigation-rail");
const { default: AccountTabsLayout } = await import(
  "../../app/(account)/(tabs)/_layout"
);
const { TabBar } = await import("../ui/tab-bar");
const { elementTree, find, findAll } = await import(
  "../ui/testing/element-tree"
);

type TabBarItems = Parameters<typeof TabBar>[0]["items"];
interface RailLinkProps {
  readonly label: string;
  readonly icon: unknown;
  readonly active: boolean;
  readonly dot?: boolean;
  readonly onPress: () => void;
}

/** The bottom bar's tabs and the rail's links, for one account. */
const shownTabs = async (
  kind: "linked" | "completion-required",
  segments: readonly string[] = ["(account)", "(tabs)", "today"]
) => {
  const registry = makeCustomerDataRegistry(
    fakeCustomerDataLayer({
      workspace: FakeWorkspace.forKind(kind),
      device: makeFakeDevice(),
    })
  );
  const unmount = registry.mount(accountAtom);
  await settle(registry, accountAtom);
  const within = (node: ReactElement) => (
    <RegistryContext.Provider value={registry}>
      <AppLocaleProvider locale="cs-CZ">
        <SafeAreaInsetsContext.Provider
          value={{ top: 0, right: 0, bottom: 0, left: 0 }}
        >
          {node}
        </SafeAreaInsetsContext.Provider>
      </AppLocaleProvider>
    </RegistryContext.Provider>
  );
  try {
    const layout = elementTree(AccountTabsLayout, {}, within);
    const tabs = find<{ tabBar: (props: unknown) => ReactNode }>(
      layout,
      TabsHost as never
    );
    const bar = tabs?.props.tabBar({
      state: { index: 0, routes: [{ key: "today", name: "today" }] },
    }) as ReactElement<{ items: TabBarItems }>;
    const screens = findAll<{
      name: string;
      options: { title: string; lazy?: boolean };
    }>(layout, TabScreen as never);
    const shown = screens.map(({ props }) => ({
      name: props.name,
      title: props.options.title,
      icon: bar.props.items[props.name]?.icon as unknown,
      dot: bar.props.items[props.name]?.dot ?? false,
    }));

    const rail = elementTree(
      NavigationRail,
      { segments, navyStatusBar: false },
      within
    );
    const scroll = find(rail, "ScrollView");
    const links = (
      [scroll?.props.children].flat() as ReactElement<RailLinkProps>[]
    ).map(({ props }) => {
      opened.length = 0;
      props.onPress();
      return {
        href: opened[0],
        title: props.label,
        icon: props.icon,
        dot: props.dot ?? false,
        active: props.active,
      };
    });
    return {
      screens: shown,
      links,
      mountedWithTabs: screens
        .filter(({ props }) => props.options.lazy === false)
        .map(({ props }) => props.name),
    };
  } finally {
    unmount();
    registry.dispose();
  }
};

test("the bottom bar and the rail show the same tabs, in the same order", async () => {
  const { screens, links } = await shownTabs("linked");
  expect(screens.map(({ name, icon }) => ({ name, icon }))).toEqual([
    { name: "today", icon: House },
    { name: "book", icon: Search },
    { name: "reservations", icon: CalendarCheck },
    { name: "account", icon: CircleUser },
  ]);
  expect(
    links.map(({ href, title, icon, dot }) => ({
      name: String(href).slice(1),
      title,
      icon,
      dot,
    }))
  ).toEqual(screens);
});

test.each(["linked", "completion-required"] as const)(
  "only Account carries a dot, and only while the profile is unfinished: %s",
  async (kind) => {
    const { screens, links } = await shownTabs(kind);
    const expected = [false, false, false, kind === "completion-required"];
    expect(screens.map(({ dot }) => dot)).toEqual(expected);
    expect(links.map(({ dot }) => dot)).toEqual(expected);
  }
);

test("the rail selects the open tab", async () => {
  const { links } = await shownTabs("linked", [
    "(account)",
    "reservations",
    "[orderId]",
  ]);
  expect(links.map(({ active }) => active)).toEqual([
    false,
    false,
    true,
    false,
  ]);
});

// Its stack then exists before a linked section arrives, so the section opens
// above the Account root (#1345).
test("only the Account tab mounts with the tabs", async () => {
  const { mountedWithTabs } = await shownTabs("linked");
  expect(mountedWithTabs).toEqual(["account"]);
});
