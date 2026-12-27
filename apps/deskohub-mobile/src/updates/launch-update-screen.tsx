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
import type { LaunchStage } from "./launch-flow";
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
  const status = stage === "required" ? offer.activity?.kind : stage;
  useEffect(() => {
    if (
      reduced !== false ||
      !status ||
      status === "pending" ||
      status === "settling" ||
      status === "landing" ||
      status === "revealing"
    ) {
      opacity.setValue(1);
      return;
    }
    opacity.setValue(0);
    const fade = Animated.timing(opacity, {
      toValue: 1,
      duration: 185,
      useNativeDriver: true,
    });
    fade.start();
    return () => fade.stop();
  }, [opacity, status, reduced]);
  const motion = (
    {
      pending: "rest",
      landing: "settling",
      required: "loading",
      settling: "settling",
      loading: "loading",
      error: "error",
      revealing: "revealing",
    } as const
  )[stage];
  const gate = stage === "required" || stage === "error";
  const caption =
    stage === "loading" ? m.update_launching({}, { locale }) : undefined;
  useLiveRegionAnnouncement(caption, "polite");
  return (
    <View accessibilityViewIsModal style={styles.screen}>
      {stage !== "revealing" && <StatusBar style="light" />}
      <LaunchMotion
        phase={motion}
        onSettled={onSettled}
        onRevealed={onRevealed}
      />
      {(gate || caption) && (
        <ScrollView
          style={[styles.statusAnchor, { marginTop: statusTopOffset }]}
          contentContainerStyle={{
            paddingBottom: insets.bottom + space.lg,
            paddingLeft: insets.left + space.xxl,
            paddingRight: insets.right + space.xxl,
          }}
        >
          <Animated.View style={{ opacity }}>
            {gate ? (
              <RequiredUpdate offer={offer} />
            ) : (
              <Text
                variant="title"
                tone="inverse"
                role="status"
                aria-live="polite"
                accessibilityLiveRegion="polite"
                style={styles.status}
              >
                {caption}
              </Text>
            )}
          </Animated.View>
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
