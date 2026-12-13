import type {
  CustomerBookableCoworkTier,
  CustomerMonitorOption,
} from "@deskohub/workspace-customer-api";
import { Image, StyleSheet, View } from "react-native";
import { tierArtwork } from "../family/cowork-tier-cards";
import type { BookingFamily } from "../selection/booking-selection";
import { spaceDrawings } from "./space-illustration";

export const bookingArtworkSize = {
  width: "30%",
  maxWidth: 116,
  height: 82,
} as const;

/** The art fades into the product row. Leave the sides open for the soft edges. */
export function BookingArtwork({
  product,
  placement,
}: {
  readonly product: {
    readonly family: BookingFamily;
    readonly tier?: CustomerBookableCoworkTier;
    readonly monitorOption?: CustomerMonitorOption;
  };
  readonly placement: "picker" | "checkout";
}) {
  const { family, tier, monitorOption } = product;
  const drawing =
    family === "cowork"
      ? tierArtwork(tier ?? "reserved-desk", monitorOption !== undefined)
      : spaceDrawings[family];
  return (
    <View aria-hidden style={styles[placement]}>
      <Image
        source={drawing.source}
        resizeMode="contain"
        style={[
          styles.art,
          family === "table" && styles.table,
          tier === "open-space" && styles.openSpace,
        ]}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  picker: bookingArtworkSize,
  checkout: { width: "30%", maxWidth: 100, height: 76 },
  art: { width: "100%", height: "100%" },
  // Offset the stairs on the left and the extra space above the table.
  openSpace: { transform: [{ translateX: -2 }, { scale: 1.06 }] },
  table: { transform: [{ translateY: -2 }, { scale: 1.12 }] },
});
