import { StatusBar } from "expo-status-bar";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { useLiveRegionAnnouncement } from "../ui/live-announcement";
import { LoadingIndicator } from "../ui/loading-indicator";
import { Text } from "../ui/text";
import { color, space } from "../ui/tokens";

/**
 * The animated white Deskohub die and status line shown on navy while a
 * cold-start over-the-air update downloads and reloads.
 */
export function LaunchUpdateStatus({ message }: { readonly message: string }) {
  useLiveRegionAnnouncement(message, "polite");
  return (
    <View style={styles.content}>
      {/* The status below says what's under way. */}
      <LoadingIndicator size="screen" tone="white" />
      <Text
        variant="title"
        tone="inverse"
        role="status"
        aria-live="polite"
        accessibilityLiveRegion="polite"
        style={styles.status}
      >
        {message}
      </Text>
    </View>
  );
}

/**
 * Full-screen navy surface replacing the static splash screen while an
 * over-the-air update is downloading at launch.
 */
export function LaunchUpdateScreen() {
  const locale = useAppLocale();
  const insets = useSafeAreaInsets();
  const message = m.update_launching({}, { locale });

  return (
    <View
      style={[
        styles.screen,
        {
          paddingTop: insets.top,
          paddingBottom: insets.bottom,
          paddingLeft: insets.left + space.xxl,
          paddingRight: insets.right + space.xxl,
        },
      ]}
    >
      <StatusBar style="light" />
      <LaunchUpdateStatus message={message} />
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    alignItems: "center",
    backgroundColor: color.navy,
    flex: 1,
    justifyContent: "center",
  },
  content: {
    alignItems: "center",
    gap: space.xl,
  },
  status: {
    textAlign: "center",
  },
});
