import { useAtomValue } from "@effect/atom-react";
import { Option } from "effect";
import { AsyncResult } from "effect/reactivity";
import { type Href, useRouter } from "expo-router";
import CalendarCheck from "lucide-react-native/icons/calendar-check";
import CircleUser from "lucide-react-native/icons/circle-user";
import House from "lucide-react-native/icons/house";
import Search from "lucide-react-native/icons/search";
import type { ComponentProps } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { bookHref } from "../booking/booking-routes";
import { accountAtom } from "../customer-api/customer-data-runtime";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { signedInDestination } from "../routing/signed-in-destination";
import { Icon } from "../ui/icon";
import { Text } from "../ui/text";
import { color, radius, space, touchTarget } from "../ui/tokens";

export const navigationRailWidth = 112;
const railIconHeight = 32;

function RailLink({
  label,
  icon,
  active,
  onPress,
  dot = false,
}: {
  readonly label: string;
  readonly icon: ComponentProps<typeof Icon>["icon"];
  readonly active: boolean;
  readonly onPress?: () => void;
  readonly dot?: boolean;
}) {
  const foreground = active ? color.action : color.ink2;
  return (
    <Pressable
      role="link"
      accessibilityLabel={label}
      accessibilityState={{ selected: active }}
      aria-current={active ? "page" : undefined}
      onPress={onPress}
      style={styles.link}
    >
      {({ pressed }) => (
        <>
          <View style={[styles.pill, (active || pressed) && styles.pillActive]}>
            <Icon icon={icon} color={foreground} />
            {dot && <View style={styles.dot} />}
          </View>
          <Text
            variant="hintStrong"
            tone={active ? "action" : "muted"}
            style={styles.linkLabel}
          >
            {label}
          </Text>
        </>
      )}
    </Pressable>
  );
}

export function NavigationRail({
  segments,
  navyStatusBar,
}: {
  readonly segments: readonly string[];
  readonly navyStatusBar: boolean;
}) {
  const locale = useAppLocale();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const account = useAtomValue(accountAtom);
  const currentAccount = AsyncResult.value(account);
  const profileMissing = Option.exists(
    currentAccount,
    ({ kind }) => kind === "completion-required"
  );
  const group = segments[1];
  const tab = signedInDestination(segments);
  const open = (href: Href) => {
    if (group === "book" || group === "reservations" || group === "passes") {
      router.dismissTo(href);
    } else {
      router.navigate(href);
    }
  };
  return (
    <View role="navigation" style={styles.rail}>
      <View
        style={[{ height: insets.top }, navyStatusBar && styles.navyStatusBar]}
      />
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[
          styles.destinations,
          {
            paddingBottom: insets.bottom + space.md,
            paddingLeft: insets.left + space.sm,
          },
        ]}
      >
        <RailLink
          onPress={() => open("/today")}
          icon={House}
          active={tab === "today"}
          label={m.passes_today({}, { locale })}
        />
        <RailLink
          onPress={() => open(bookHref)}
          icon={Search}
          active={tab === "book"}
          label={m.navigation_reserve({}, { locale })}
        />
        <RailLink
          onPress={() => open("/reservations")}
          icon={CalendarCheck}
          active={tab === "reservations"}
          label={m.account_tab_reservations({}, { locale })}
        />
        <RailLink
          onPress={() => open("/account")}
          icon={CircleUser}
          active={tab === "account"}
          label={m.account_tab_account({}, { locale })}
          dot={profileMissing}
        />
      </ScrollView>
    </View>
  );
}

const styles = StyleSheet.create({
  rail: {
    width: navigationRailWidth,
    backgroundColor: color.surface,
    borderRightColor: color.line,
    borderRightWidth: StyleSheet.hairlineWidth,
  },
  navyStatusBar: { backgroundColor: color.navy },
  destinations: {
    flexGrow: 1,
    justifyContent: "center",
    gap: space.sm,
    paddingTop: space.md,
    paddingRight: space.sm,
  },
  link: {
    alignItems: "center",
    gap: space.xxs,
    justifyContent: "center",
    minHeight: touchTarget,
    paddingVertical: space.xs,
  },
  pill: {
    alignItems: "center",
    borderRadius: railIconHeight / 2,
    height: railIconHeight,
    justifyContent: "center",
    overflow: "hidden",
    width: 56,
  },
  pillActive: { backgroundColor: color.actionTint },
  dot: {
    backgroundColor: color.action,
    borderColor: color.surface,
    borderRadius: radius.pill,
    borderWidth: 2,
    height: space.sm,
    position: "absolute",
    right: space.md,
    top: space.xxs,
    width: space.sm,
  },
  linkLabel: { maxWidth: "100%", textAlign: "center" },
});
