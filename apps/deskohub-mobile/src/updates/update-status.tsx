import { StyleSheet, View } from "react-native";
import type { AppLocale } from "../i18n/app-locale";
import { useAppLocale } from "../i18n/locale-context";
import { m } from "../i18n/messages";
import { Button } from "../ui/controls";
import { Text } from "../ui/text";
import { color, radius, space } from "../ui/tokens";
import type { UpdateActivity } from "./update-activity";

export function updateStatus(activity: UpdateActivity, locale: AppLocale) {
  switch (activity.kind) {
    case "working":
      return { message: m.update_working({}, { locale }) };
    case "downloading":
      return { message: m.update_downloading({}, { locale }) };
    case "permission":
      return {
        message: m.update_permission({}, { locale }),
        action: m.update_settings({}, { locale }),
      };
    case "error":
      return {
        message: m.update_error({}, { locale }),
        action: m.account_retry({}, { locale }),
      };
    case "idle":
      return { action: m.update_accept({}, { locale }) };
  }
}

export function UpdateProgress({
  fraction,
  label,
}: {
  readonly fraction: number;
  readonly label: string;
}) {
  const value = Number.isFinite(fraction)
    ? Math.round(100 * Math.max(0, Math.min(1, fraction)))
    : 0;
  return (
    <View
      style={styles.track}
      accessibilityRole="progressbar"
      accessibilityLabel={label}
      accessibilityValue={{ min: 0, max: 100, now: value }}
    >
      <View style={[styles.fill, { width: `${value}%` }]} />
    </View>
  );
}
const styles = StyleSheet.create({
  track: {
    height: 8,
    borderRadius: radius.field,
    backgroundColor: color.line,
    overflow: "hidden",
    alignSelf: "stretch",
  },
  fill: { flex: 1, backgroundColor: color.action },
});

/** In a running app the offer stays in place, including in the quiet card. */
export function UpdateFeedback({
  activity,
  accept,
  dismiss,
  fallback,
  inverse = false,
}: {
  readonly activity: UpdateActivity;
  readonly accept: () => void;
  readonly dismiss: () => void;
  readonly fallback?: (() => void) | undefined;
  readonly inverse?: boolean;
}) {
  const locale = useAppLocale();
  const { message, action } = updateStatus(activity, locale);
  return (
    <View style={[feedback.card, inverse ? feedback.inverse : feedback.paper]}>
      <Text
        role="status"
        aria-live="polite"
        // Text doesn't map `aria-live` to Android's live region; View does.
        accessibilityLiveRegion="polite"
        tone={inverse ? "inverse" : "default"}
      >
        {message}
      </Text>
      {activity.kind === "downloading" && (
        <UpdateProgress
          fraction={activity.fraction}
          label={m.update_downloading({}, { locale })}
        />
      )}
      {action && (
        <View style={feedback.actions}>
          {activity.kind === "error" && (
            <Button
              width="content"
              variant={inverse ? "inverse" : "secondary"}
              label={m.update_prompt_dismiss({}, { locale })}
              onPress={dismiss}
            />
          )}
          <Button width="content" label={action} onPress={accept} />
        </View>
      )}
      {fallback && (
        <Button
          variant={inverse ? "inverse" : "secondary"}
          label={m.update_browser({}, { locale })}
          onPress={fallback}
        />
      )}
    </View>
  );
}
const feedback = StyleSheet.create({
  card: { gap: space.md, padding: space.lg, borderRadius: radius.group },
  inverse: { backgroundColor: color.navy },
  paper: { backgroundColor: color.surface },
  actions: {
    flexDirection: "row",
    flexWrap: "wrap",
    justifyContent: "flex-end",
    gap: space.sm,
  },
});
