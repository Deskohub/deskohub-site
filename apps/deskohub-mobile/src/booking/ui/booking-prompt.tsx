import type { ReactNode } from "react";
import { Image, StyleSheet, useWindowDimensions, View } from "react-native";
import { Card } from "../../ui/card";
import { Skeleton } from "../../ui/skeleton";
import { radius, space } from "../../ui/tokens";
import { contentColumnWidth } from "../../ui/viewport";
import { SpaceIllustration } from "./space-illustration";

/** Give the space the lead when there's no ticket to show. Leave room for the action on short screens. */
export function BookingPrompt({
  artwork,
  children,
}: {
  readonly artwork: "venue" | "desk" | "loading";
  readonly children: ReactNode;
}) {
  const { height, fontScale } = useWindowDimensions();
  const artHeight = Math.min(
    420,
    Math.round((height * 0.46) / Math.max(1, fontScale))
  );
  return (
    <View style={styles.prompt}>
      <Card padding="none">
        <View style={styles.art} aria-hidden>
          {artwork === "venue" && (
            <Image
              source={require("../../../assets/images/sign-in-hero.jpg")}
              resizeMode="cover"
              style={[styles.photo, { height: artHeight }]}
            />
          )}
          {artwork === "loading" && (
            <Skeleton width="100%" height={artHeight} radius={0} />
          )}
          {artwork === "desk" && (
            <SpaceIllustration family="cowork" span="full" height={artHeight} />
          )}
        </View>
        <View style={styles.actions}>{children}</View>
      </Card>
    </View>
  );
}

const styles = StyleSheet.create({
  photo: { width: "100%" },
  prompt: {
    alignSelf: "center",
    width: "100%",
    maxWidth: contentColumnWidth.form,
  },
  art: {
    overflow: "hidden",
    borderTopLeftRadius: radius.card,
    borderTopRightRadius: radius.card,
  },
  actions: { padding: space.xl, gap: space.md },
});
