import ChevronDown from "lucide-react-native/icons/chevron-down";
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { Icon } from "./icon";
import { Text } from "./text";
import { space, touchTarget } from "./tokens";

/**
 * A question that opens its answer in place: a navy label with a chevron,
 * the whole row one button, and quiet text under it while open.
 */
export function Disclosure({
  label,
  children,
  initiallyOpen = false,
}: {
  readonly label: string;
  readonly children: string;
  /** Draws it open at first; for the gallery and captures. */
  readonly initiallyOpen?: boolean;
}) {
  const [open, setOpen] = useState(initiallyOpen);
  return (
    <View>
      <Pressable
        role="button"
        aria-expanded={open}
        onPress={() => setOpen((shown) => !shown)}
        style={({ pressed }) => [styles.toggle, pressed && styles.pressed]}
      >
        <Text variant="label" style={styles.label}>
          {label}
        </Text>
        <View style={open && styles.flipped}>
          <Icon icon={ChevronDown} size={18} />
        </View>
      </Pressable>
      {open && (
        <Text variant="bodySmall" tone="muted" style={styles.body}>
          {children}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  toggle: {
    alignItems: "center",
    flexDirection: "row",
    gap: space.sm,
    minHeight: touchTarget,
  },
  pressed: { opacity: 0.6 },
  label: { flexShrink: 1 },
  flipped: { transform: [{ rotate: "180deg" }] },
  body: { paddingBottom: space.sm },
});
