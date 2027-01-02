import { StatusBar } from "expo-status-bar";
import { useEffect, useState } from "react";
import {
  Animated,
  BackHandler,
  Pressable,
  ScrollView,
  StyleSheet,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { AppLocale } from "../i18n/app-locale";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { Button } from "../ui/controls";
import { LaunchMotion } from "../ui/launch-motion";
import { useLiveRegionAnnouncement } from "../ui/live-announcement";
import { LoadingIndicator } from "../ui/loading-indicator";
import { loadingIndicatorLayout } from "../ui/loading-indicator-presentation";
import { useReducedMotion } from "../ui/reduced-motion";
import { Text } from "../ui/text";
import { space } from "../ui/tokens";
import { captionFadeMs, type LaunchStage } from "./launch-flow";
import type { UpdateOffer } from "./update-offer";
import { UpdateProgress, updateStatus } from "./update-status";

const statusTopOffset =
  loadingIndicatorLayout("splash").dieHeight / 2 + space.xxl;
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

type VisibleStage = Exclude<LaunchStage, "done">;

const launchCaption = (stage: VisibleStage, locale: AppLocale) => {
  if (stage === "loading") return m.update_launching({}, { locale });
  if (stage === "waiting" || stage === "parking")
    return m.launch_preparing({}, { locale });
  return undefined;
};

export function LaunchUpdateScreen({
  stage,
  offer,
  onSettled,
  onRevealed,
}: {
  readonly stage: VisibleStage;
  readonly offer: UpdateOffer;
  readonly onSettled: () => void;
  readonly onRevealed: () => void;
}) {
  const locale = useAppLocale();
  const insets = useSafeAreaInsets();
  const blocking = offer.requirement !== undefined;
  useEffect(() => {
    if (!blocking) return;
    const handler = BackHandler.addEventListener(
      "hardwareBackPress",
      () => true
    );
    return () => handler.remove();
  }, [blocking]);
  const reduced = useReducedMotion();
  const [opacity] = useState(() => new Animated.Value(1));
  const gate = stage === "required" || stage === "error";
  const caption = launchCaption(stage, locale);
  // One caption replaces another in place; only new content fades in.
  const required = stage === "required" ? offer.activity?.kind : undefined;
  const content = caption ? "caption" : (gate && (required ?? stage)) || "none";
  useEffect(() => {
    if (reduced !== false) {
      opacity.setValue(1);
      return;
    }
    // Clear while nothing shows, so the next content cannot flash first.
    opacity.setValue(0);
    if (content === "none") return;
    const fade = Animated.timing(opacity, {
      toValue: 1,
      duration: captionFadeMs,
      useNativeDriver: true,
    });
    fade.start();
    return () => fade.stop();
  }, [opacity, content, reduced]);
  const motion = (
    {
      pending: "rest",
      waiting: "rest",
      parking: "settling",
      landing: "settling",
      required: "loading",
      settling: "settling",
      loading: "loading",
      error: "error",
      revealing: "revealing",
    } as const
  )[stage];
  useLiveRegionAnnouncement(caption, "polite");
  return (
    <View accessibilityViewIsModal style={styles.screen}>
      {stage !== "revealing" && <StatusBar style="light" />}
      <LaunchMotion
        phase={motion}
        onSettled={onSettled}
        onRevealed={onRevealed}
      />
      {stage !== "revealing" && (
        <ScrollView
          style={[styles.statusAnchor, { marginTop: statusTopOffset }]}
          contentContainerStyle={{
            paddingBottom: insets.bottom + space.lg,
            paddingLeft: insets.left + space.xxl,
            paddingRight: insets.right + space.xxl,
          }}
        >
          {gate ? (
            <Animated.View style={{ opacity }}>
              <RequiredUpdate offer={offer} />
            </Animated.View>
          ) : (
            // Mounted under the splash, so the first caption is announced;
            // Android would drop a view that draws nothing.
            <View collapsable={false} role="status" aria-live="polite">
              {caption !== undefined && (
                <Animated.View style={{ opacity }}>
                  <Text variant="title" tone="inverse" style={styles.status}>
                    {caption}
                  </Text>
                </Animated.View>
              )}
            </View>
          )}
        </ScrollView>
      )}
    </View>
  );
}

function RequiredUpdate({ offer }: { readonly offer: UpdateOffer }) {
  const locale = useAppLocale();
  const activity = offer.activity ?? { kind: "idle" };
  const { message, action } = updateStatus(activity, locale);
  const heading = m.update_required({}, { locale });
  useLiveRegionAnnouncement(message ?? heading, "polite");
  return (
    <View style={styles.content}>
      <View>
        <Text
          variant="title"
          role="heading"
          tone="inverse"
          style={styles.status}
        >
          {heading}
        </Text>
        {/* Stays mounted, so the first message is announced too; Android
            would drop a view that draws nothing. */}
        <View
          collapsable={false}
          role="status"
          aria-live="polite"
          style={message !== undefined && styles.message}
        >
          {message !== undefined && (
            <Text tone="inverse" variant="body" style={styles.status}>
              {message}
            </Text>
          )}
        </View>
      </View>
      {activity.kind === "downloading" && (
        <UpdateProgress
          fraction={activity.fraction}
          label={m.update_downloading({}, { locale })}
        />
      )}
      {action && (
        <View style={styles.actions}>
          <Button label={action} onPress={offer.accept} />
          {offer.fallback && (
            <Pressable
              accessibilityRole="button"
              onPress={offer.fallback}
              style={styles.fallback}
            >
              <Text variant="button" tone="inverse" style={styles.status}>
                {m.update_browser({}, { locale })}
              </Text>
            </Pressable>
          )}
        </View>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  screen: { ...StyleSheet.absoluteFill },
  statusAnchor: {
    position: "absolute",
    top: "50%",
    bottom: 0,
    left: 0,
    right: 0,
  },
  content: { alignItems: "center", gap: space.xl },
  message: { marginTop: space.xl },
  actions: { alignSelf: "stretch", gap: space.sm },
  fallback: { minHeight: 48, justifyContent: "center" },
  status: { textAlign: "center" },
});
