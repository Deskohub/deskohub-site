import MapPin from "lucide-react-native/icons/map-pin";
import { Image, StyleSheet, View } from "react-native";
import { Icon } from "./icon";
import { Text } from "./text";
import { color, space } from "./tokens";

const logo = require("../../assets/images/logo-color-on-navy.png");

/** Compact brand and venue line shared by the root destinations. */
export function WorkspaceBrand() {
  return (
    <View style={styles.line}>
      <View style={styles.item}>
        <Image aria-hidden source={logo} style={styles.logo} />
        <Text variant="headline" tone="inverse" style={styles.name}>
          deskohub
        </Text>
      </View>
      <View style={styles.item}>
        <Icon icon={MapPin} color={color.white} size={16} />
        <Text variant="hintStrong" tone="inverse">
          Praha 8
        </Text>
      </View>
    </View>
  );
}
const styles = StyleSheet.create({
  line: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    justifyContent: "space-between",
    gap: space.sm,
    marginBottom: space.md,
  },
  item: { alignItems: "center", flexDirection: "row", gap: space.xs },
  logo: { height: 24, width: 21 },
  name: { letterSpacing: -0.6 },
});
