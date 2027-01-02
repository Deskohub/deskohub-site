import RotateCcw from "lucide-react-native/icons/rotate-ccw";
import WifiOff from "lucide-react-native/icons/wifi-off";
import { useEffect, useState } from "react";
import { StyleSheet, View } from "react-native";
import { Card } from "./card";
import { Button } from "./controls";
import type { EmailLink } from "./email-link";
import { EmptyState } from "./empty-state";
import type { IconComponent } from "./icon";
import { useLiveRegionAnnouncement } from "./live-announcement";
import { idleLiveRegionLayout } from "./notice-presentation";
import { Text } from "./text";
import { space } from "./tokens";

/**
 * Replaces the screen's content when it couldn't load: a card in the
 * content's place (over a tab root's masthead, like the content) with an
 * empty state that says so, and a retry button that shows progress while the retry runs. Its
 * alert region mounts empty and takes the message right after, since screen
 * readers often skip a region inserted together with its text. With a
 * `title` naming what didn't load, `message` is the line under it.
 */
export function ErrorState({
  title,
  message,
  retryLabel,
  onRetry,
  retrying = false,
  icon = WifiOff,
  email,
}: {
  readonly title?: string;
  readonly message: string;
  readonly retryLabel: string;
  readonly onRetry: () => void;
  readonly retrying?: boolean;
  /** What the failure is about; a lost connection unless said otherwise. */
  readonly icon?: IconComponent;
  /** The address in `message`, under a `title`, to show as a link. */
  readonly email?: EmailLink;
}) {
  const [alert, setAlert] = useState<string>();
  const headline = title ?? message;
  useEffect(() => setAlert(headline), [headline]);
  return (
    <Card padding="none">
      <View style={styles.errorCard}>
        <EmptyState
          icon={icon}
          title={alert ?? ""}
          body={title === undefined ? undefined : message}
          live="assertive"
          email={email}
        >
          <Button
            variant="secondary"
            icon={RotateCcw}
            label={retryLabel}
            onPress={onRetry}
            busy={retrying}
          />
        </EmptyState>
      </View>
    </Card>
  );
}

/**
 * A quiet status line that says content already on screen is being
 * refreshed. It stays mounted as a status region and shows `label` only
 * while `refreshing`, and takes no room while idle. It draws no indicator of its own: the screen's
 * `ScrollScreen` shows the one loading indicator at the top.
 */
export function RefreshingIndicator({
  refreshing,
  label,
}: {
  readonly refreshing: boolean;
  readonly label: string;
}) {
  const message = refreshing ? label : undefined;
  useLiveRegionAnnouncement(message, "polite");
  return (
    <Text
      role="status"
      aria-live="polite"
      // Text doesn't map `aria-live` to Android's live region; View does.
      accessibilityLiveRegion="polite"
      variant="caption"
      tone="muted"
      // Idle, it takes no room, so the first content still overlaps a tab
      // root's masthead.
      style={refreshing ? styles.refreshing : idleLiveRegionLayout}
    >
      {message ?? ""}
    </Text>
  );
}

const styles = StyleSheet.create({
  errorCard: {
    paddingBottom: space.xxl,
    paddingHorizontal: space.xs,
    paddingTop: space.sm,
  },
  refreshing: { textAlign: "center" },
});
