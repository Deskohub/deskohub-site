import { Image, StyleSheet, View } from "react-native";
import { color, space } from "../../ui/tokens";

export const spaceDrawings = {
  table: {
    source: require("../../../assets/images/booking/team-table.webp"),
    aspectRatio: 640 / 480,
  },
  "meeting-room": {
    source: require("../../../assets/images/booking/meeting-room-illustration.webp"),
    aspectRatio: 900 / 759,
    bottomCrop: 0.08,
  },
  office: {
    source: require("../../../assets/images/booking/office-illustration.webp"),
    aspectRatio: 900 / 701,
    // Keep the office chair feet on the bottom edge.
    bottomCrop: 0,
  },
} as const;

/** Size the frame first so the web image's intrinsic height cannot stretch the row. */
export function TeamTableIllustration({
  placement,
}: {
  readonly placement: "hero" | "offer";
}) {
  return (
    <View aria-hidden style={styles[placement]}>
      <Image
        source={spaceDrawings.table.source}
        resizeMode="contain"
        style={styles.whole}
      />
    </View>
  );
}

/** Full-width room banners keep their existing 140% crop. */
export function SpaceIllustration({
  family,
  height,
}: {
  readonly family: "office" | "meeting-room";
  readonly height: number;
}) {
  const drawing = spaceDrawings[family];
  const drawingHeight = height * 1.4;
  return (
    <View aria-hidden style={[styles.box, { height }]}>
      <Image
        source={drawing.source}
        resizeMode="contain"
        style={[
          styles.banner,
          {
            aspectRatio: drawing.aspectRatio,
            height: drawingHeight,
            top: height * (1 + drawing.bottomCrop) - drawingHeight,
          },
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  offer: {
    width: "34%",
    maxWidth: 128,
    aspectRatio: spaceDrawings.table.aspectRatio,
  },
  hero: {
    alignSelf: "center",
    width: "90%",
    maxWidth: 312,
    aspectRatio: spaceDrawings.table.aspectRatio,
    marginTop: -space.md,
    marginBottom: -space.sm,
  },
  banner: { position: "absolute" },
  box: {
    alignSelf: "stretch",
    alignItems: "center",
    backgroundColor: color.illustrationTint,
    overflow: "hidden",
  },
  whole: { height: "100%", width: "100%" },
});
