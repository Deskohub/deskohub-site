import { StatusBar } from "expo-status-bar";
import { StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { useLiveRegionAnnouncement } from "../ui/live-announcement";
import { LoadingIndicator } from "../ui/loading-indicator";
import { loadingIndicatorLayout } from "../ui/loading-indicator-presentation";
import { Text } from "../ui/text";
import { color, space } from "../ui/tokens";

/**
 * Alignment metrics that keep the `splash` loading die's resting silhouette at
 * the exact centre of the full window, matching the native splash screen:
 * `translateY` cancels the hop headroom above frame 0, and `statusTopOffset`
 * places the status text cleanly below the resting die without pushing the
 * logo upward.
 */
export const splashLogoAlignment = () => {
  const layout = loadingIndicatorLayout("splash");
  return {
    translateY: layout.height / 2 - layout.dieCenterY,
    statusTopOffset: layout.dieHeight / 2 + space.xxl,
  };
};

/**
 * The animated white Deskohub die and status line shown on navy for inline
 * previews (such as the design-system gallery).
 */
export function LaunchUpdateStatus({ message }: { readonly message: string }) {
  useLiveRegionAnnouncement(message, "polite");
  return (
    <View style={styles.content}>
      {/* The status below says what's under way. */}
      <LoadingIndicator size="splash" tone="white" />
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
 * over-the-air update is downloading at launch. The resting die stays locked
 * to the exact centre and size of the native splash logo, while the status
 * line sits beneath it without shifting the logo.
 */
export function LaunchUpdateScreen() {
  const locale = useAppLocale();
  const insets = useSafeAreaInsets();
  const message = m.update_launching({}, { locale });
  const { translateY, statusTopOffset } = splashLogoAlignment();

  useLiveRegionAnnouncement(message, "polite");

  return (
    <View style={styles.screen}>
      <StatusBar style="light" />
      <View style={styles.logoAnchor}>
        <View style={{ transform: [{ translateY }] }}>
          {/* The status below says what's under way. */}
          <LoadingIndicator size="splash" tone="white" />
        </View>
      </View>
      <View
        style={[
          styles.statusAnchor,
          {
            paddingTop: statusTopOffset,
            paddingBottom: insets.bottom + space.lg,
            paddingLeft: insets.left + space.xxl,
            paddingRight: insets.right + space.xxl,
          },
        ]}
      >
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
    </View>
  );
}

const styles = StyleSheet.create({
  screen: {
    backgroundColor: color.navy,
    flex: 1,
  },
  logoAnchor: {
    ...StyleSheet.absoluteFill,
    alignItems: "center",
    justifyContent: "center",
  },
  statusAnchor: {
    alignItems: "center",
    left: 0,
    position: "absolute",
    right: 0,
    top: "50%",
  },
  content: {
    alignItems: "center",
    gap: space.xl,
  },
  status: {
    textAlign: "center",
  },
});
