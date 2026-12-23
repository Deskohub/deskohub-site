import { useAtomValue } from "@effect/atom-react";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import CalendarCheck from "lucide-react-native/icons/calendar-check";
import CircleUser from "lucide-react-native/icons/circle-user";
import House from "lucide-react-native/icons/house";
import Search from "lucide-react-native/icons/search";
import { accountRootHref } from "../account/account-root";
import { bookHref, reservationsHref } from "../booking/booking-routes";
import { accountAtom } from "../customer-api/customer-data-runtime";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { startTabHref } from "../routing/start-tab";

/**
 * The signed-in app's main tabs, in order: the bottom bar and, on wide
 * screens, the navigation rail. `name` is the tab's route under
 * `app/(account)/(tabs)`.
 */
export const accountTabs = [
  {
    name: "today",
    href: startTabHref.today,
    icon: House,
    title: m.passes_today,
  },
  {
    name: "book",
    href: bookHref,
    icon: Search,
    title: m.navigation_reserve,
  },
  {
    name: "reservations",
    href: reservationsHref,
    icon: CalendarCheck,
    title: m.account_tab_reservations,
  },
  {
    name: "account",
    href: accountRootHref,
    icon: CircleUser,
    title: m.account_tab_account,
  },
] as const;

export type AccountTabName = (typeof accountTabs)[number]["name"];

/**
 * The tabs as the navigation shows them now, titled in the app's language.
 * Account carries a dot while the profile isn't finished.
 */
export const useAccountTabs = () => {
  const locale = useAppLocale();
  const profileMissing = Option.exists(
    AsyncResult.value(useAtomValue(accountAtom)),
    ({ kind }) => kind === "completion-required"
  );
  return accountTabs.map(({ name, href, icon, title }) => ({
    name,
    href,
    icon,
    title: title({}, { locale }),
    dot: name === "account" && profileMissing,
  }));
};
