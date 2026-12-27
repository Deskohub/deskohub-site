import { type Href, useRouter } from "expo-router";
import type { ComponentProps } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { signedInDestination } from "../routing/signed-in-destination";
import { Icon } from "../ui/icon";
import { Text } from "../ui/text";
import { color, radius, space, touchTarget } from "../ui/tokens";
import { useAccountTabs } from "./account-tabs";

export const navigationRailWidth = 112;
const railIconHeight = 32;

function RailLink({
  label,
  icon,
  active,
  onPress,
  dot,
}: {
  readonly label: string;
  readonly icon: ComponentProps<typeof Icon>["icon"];
  readonly active: boolean;
  readonly onPress: () => void;
  readonly dot: boolean;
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
  const tabs = useAccountTabs();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const group = segments[1];
  const selected = signedInDestination(segments);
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
        {tabs.map(({ name, href, icon, title, dot }) => (
          <RailLink
            key={name}
            onPress={() => open(href)}
            icon={icon}
            active={name === selected}
            label={title}
            dot={dot}
          />
        ))}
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
