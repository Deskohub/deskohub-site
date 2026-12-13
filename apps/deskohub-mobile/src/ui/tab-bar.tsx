import type { BottomTabBarProps } from "expo-router/tabs";
import { BottomTabBarHeightCallbackContext } from "expo-router/tabs";
import { use, useState } from "react";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import { Icon, type IconComponent } from "./icon";
import { Text } from "./text";
import { useToastObstruction } from "./toast";
import { brandText, color, radius, space, touchTarget } from "./tokens";
import { useViewport } from "./viewport";

export interface TabBarItem {
  readonly icon: IconComponent;
  readonly dot?: boolean;
}

export const tabBarHeight = 68;

/** The measured height includes wrapped labels and the bottom safe area. */
export function TabBar({
  state,
  descriptors,
  emitter,
  navigateToTab,
  insets,
  items,
  hidden = false,
}: Pick<
  BottomTabBarProps,
  "state" | "descriptors" | "emitter" | "navigateToTab" | "insets"
> & {
  readonly items: Readonly<Record<string, TabBarItem>>;
  /** The open screen has its own footer: the bar takes no room at all. */
  readonly hidden?: boolean;
}) {
  const [measured, setMeasured] = useState(0);
  const { availableWidth } = useViewport();
  const height = tabBarHeight + insets.bottom;
  const onHeightChange = use(BottomTabBarHeightCallbackContext);
  useToastObstruction(hidden ? 0 : measured || height);
  if (hidden) return null;
  return (
    <View
      role="tablist"
      onLayout={({ nativeEvent: { layout } }) => {
        setMeasured(layout.height);
        onHeightChange?.(layout.height);
      }}
      style={[
        styles.bar,
        {
          minHeight: height,
          paddingBottom: insets.bottom + space.xs,
          paddingLeft: insets.left + space.xs,
          paddingRight: insets.right + space.xs,
        },
      ]}
    >
      {state.routes.map((route, index) => {
        const item = items[route.name];
        if (item === undefined) return null;
        const focused = index === state.index;
        const options = descriptors[route.key]?.options;
        const label = options?.tabBarAccessibilityLabel ?? options?.title;
        const onPress = () => {
          const event = emitter.emit({
            type: "tabPress",
            target: route.key,
            canPreventDefault: true,
          });
          if (!focused && !event.defaultPrevented) navigateToTab(route.key);
        };
        const onLongPress = () =>
          emitter.emit({ type: "tabLongPress", target: route.key });
        return (
          <Pressable
            key={route.key}
            // TalkBack and the web announce tabs; VoiceOver ignores `tab`.
            role={Platform.OS === "ios" ? "button" : "tab"}
            aria-label={label}
            aria-selected={focused}
            onPress={onPress}
            onLongPress={onLongPress}
            style={styles.tab}
          >
            {({ pressed }) => (
              <View
                style={[
                  styles.pill,
                  pressed && styles.pillPressed,
                  focused && styles.pillActive,
                ]}
              >
                <View>
                  <Icon
                    icon={item.icon}
                    size={26}
                    color={focused ? color.action : color.ink2}
                  />
                  {item.dot === true && <View aria-hidden style={styles.dot} />}
                </View>
                <Text
                  variant="caption"
                  tone={focused ? "action" : "muted"}
                  style={[
                    styles.label,
                    availableWidth < 350 && styles.compactLabel,
                  ]}
                >
                  {options?.title ?? label}
                </Text>
              </View>
            )}
          </Pressable>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    backgroundColor: color.surface,
    borderTopWidth: StyleSheet.hairlineWidth,
    borderTopColor: color.line,
    flexDirection: "row",
    paddingTop: space.xs,
    gap: space.xxs,
  },
  tab: {
    flexGrow: 1,
    flexShrink: 1,
    minWidth: touchTarget,
    minHeight: touchTarget,
  },
  pill: {
    flex: 1,
    borderRadius: radius.card,
    alignItems: "center",
    justifyContent: "center",
    gap: space.xxs,
    paddingVertical: space.xs,
    paddingHorizontal: space.xxs,
  },
  compactLabel: { ...brandText(11, 15, 500), letterSpacing: -0.25 },
  label: { textAlign: "center", maxWidth: "100%" },
  pillPressed: { backgroundColor: color.pressed },
  dot: {
    backgroundColor: color.action,
    borderColor: color.surface,
    borderRadius: radius.pill,
    borderWidth: 2,
    // 8 across inside its white ring, at the icon's top end.
    height: 12,
    position: "absolute",
    right: -5,
    top: -3,
    width: 12,
  },
  pillActive: { backgroundColor: color.actionTint },
});
