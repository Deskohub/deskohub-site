import Users from "lucide-react-native/icons/users";
import { Image, StyleSheet, View } from "react-native";
import { Icon } from "../../ui/icon";
import { color, radius } from "../../ui/tokens";
import { tierArtwork } from "../family/cowork-tier-cards";
import type { BookingSelection } from "../selection/booking-selection";
import { SpaceIllustration } from "./space-illustration";

export function BookingArtwork({
  selection,
}: {
  readonly selection: BookingSelection;
}) {
  return (
    <View style={styles.frame} aria-hidden>
      <ProductDrawing selection={selection} />
    </View>
  );
}
function ProductDrawing({
  selection,
}: {
  readonly selection: BookingSelection;
}) {
  if (selection.family === "table")
    return (
      <View style={styles.center}>
        <Icon icon={Users} size={30} color={color.navy} />
      </View>
    );
  if (selection.family === "cowork")
    return (
      <Image
        resizeMode="contain"
        style={styles.art}
        source={
          tierArtwork(
            selection.tier === "open-space" ? "open-space" : "reserved-desk",
            selection.monitorOption !== undefined
          ).source
        }
      />
    );
  return (
    <SpaceIllustration family={selection.family} span="half" height={60} />
  );
}
const styles = StyleSheet.create({
  center: { alignItems: "center" },
  frame: {
    width: 72,
    height: 60,
    overflow: "hidden",
    justifyContent: "center",
    backgroundColor: color.illustrationTint,
    borderRadius: radius.tile,
  },
  art: { width: "100%", height: "100%" },
});
