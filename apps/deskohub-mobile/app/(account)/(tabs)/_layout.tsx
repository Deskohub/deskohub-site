import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import { Tabs } from "expo-router";
import { getFocusedRouteNameFromRoute } from "expo-router/react-navigation";
import { accountTabOptions } from "../../../src/account/account-root";
import { useAccountTabs } from "../../../src/navigation/account-tabs";
import { tabScreenOptions } from "../../../src/navigation/navigation";
import { useBackToStartTab } from "../../../src/routing/back-to-start-tab";
import { startTabAtom } from "../../../src/routing/start-tab";
import { tabBarHidden } from "../../../src/routing/tab-bar-visibility";
import { TabBar } from "../../../src/ui/tab-bar";
import { useViewport } from "../../../src/ui/viewport";

/**
 * The app opens on the start tab (see `startTabAtom` and the `/` route), and
 * system back from another tab's root returns to it before leaving the app.
 */
export default function AccountTabsLayout() {
  const tabs = useAccountTabs();
  const { isWide } = useViewport();
  const startTab = useAtomValue(startTabAtom);
  const items = Object.fromEntries(
    tabs.map(({ name, icon, dot }) => [name, { icon, dot }])
  );
  useBackToStartTab(
    AsyncResult.isSuccess(startTab) ? startTab.value : undefined
  );
  return (
    <Tabs
      backBehavior="none"
      screenOptions={tabScreenOptions}
      tabBar={(props) => {
        // A form with its own sticky footer, such as the profile, hides the
        // bar while it shows (see `tabBarHidden`).
        const tab = props.state.routes[props.state.index];
        return (
          <TabBar
            {...props}
            items={items}
            hidden={
              isWide ||
              (tab !== undefined &&
                tabBarHidden(tab.name, getFocusedRouteNameFromRoute(tab)))
            }
          />
        );
      }}
    >
      {tabs.map(({ name, title }) => (
        <Tabs.Screen
          key={name}
          name={name}
          options={{ ...(name === "account" && accountTabOptions), title }}
        />
      ))}
    </Tabs>
  );
}
