import Info from "lucide-react-native/icons/info";
import type { ReactNode } from "react";
import { Image, Pressable, StyleSheet, View } from "react-native";
import type { tierArtwork } from "../../../booking/family/cowork-tier-cards";
import { Icon, type IconComponent } from "../../../ui/icon";
import { RadioMark, radioCardStyle } from "../../../ui/radio-card";
import { Text } from "../../../ui/text";
import { color, radius, space } from "../../../ui/tokens";
import { useChoiceGroup } from "../../../ui/use-choice-group";

type Choice<Value> = {
  readonly value: Value;
  readonly label: string;
  readonly disabled?: boolean;
  /** The illustration behind the card's right half. */
  readonly artwork?: ReturnType<typeof tierArtwork>;
  /** A small illustration before the card's text, with the radio after it. */
  readonly thumbnail?: ReturnType<typeof tierArtwork>;
  readonly content: ReactNode;
};

/** Pass choices have the radio mark on the right and use the full card as a target. */
export function ChooseCards<Value extends string | number>({
  label,
  options,
  selected,
  disabled: groupDisabled = false,
  onSelect,
  direction = "column",
}: {
  readonly label: string;
  readonly options: ReadonlyArray<Choice<Value>>;
  readonly selected: Value | undefined;
  /** Turns every option off, whatever its own state. */
  readonly disabled?: boolean;
  readonly onSelect: (value: Value) => void;
  /** `row` sets short options side by side, each an equal share. */
  readonly direction?: "column" | "row";
}) {
  const option = useChoiceGroup({
    options: options.map(({ value, disabled = false }) => ({
      value,
      disabled: groupDisabled || disabled,
    })),
    selected,
    onSelect: (value) => {
      if (value !== selected) onSelect(value);
    },
  });

  return (
    <View
      role="radiogroup"
      aria-label={label}
      style={[styles.group, direction === "row" && styles.row]}
    >
      {options.map(
        ({
          value,
          label: title,
          disabled: optionDisabled = false,
          artwork,
          thumbnail,
          content,
        }) => {
          const checked = value === selected;
          const disabled = groupDisabled || optionDisabled;
          return (
            <Pressable
              key={value}
              {...option(value)}
              style={({ pressed }) => [
                radioCardStyle({ checked, disabled, pressed }),
                styles.card,
                artwork && styles.illustratedCard,
                // The thumbnail sits closer to the edge; the outline's width
                // comes off the inset so the content never shifts.
                thumbnail && [
                  styles.thumbnailCard,
                  { paddingLeft: space.sm - (checked ? 2 : 1) },
                ],
                direction === "row" && styles.rowCard,
              ]}
            >
              {thumbnail && (
                <Image
                  aria-hidden
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  source={thumbnail.source}
                  resizeMode="contain"
                  style={styles.thumbnail}
                />
              )}
              {artwork && (
                <View
                  aria-hidden
                  accessibilityElementsHidden
                  importantForAccessibility="no-hide-descendants"
                  pointerEvents="none"
                  style={styles.artFrame}
                >
                  <Image
                    source={artwork.source}
                    resizeMode="contain"
                    style={[styles.art, { aspectRatio: artwork.aspectRatio }]}
                  />
                </View>
              )}
              {thumbnail ? (
                <>
                  <View style={styles.thumbnailText}>
                    <Text
                      variant="headline"
                      style={disabled && styles.disabledTitle}
                    >
                      {title}
                    </Text>
                    {content}
                  </View>
                  <RadioMark checked={checked} disabled={disabled} />
                </>
              ) : (
                <>
                  <View style={styles.heading}>
                    <Text
                      variant={artwork ? "title" : "headline"}
                      style={[styles.title, disabled && styles.disabledTitle]}
                    >
                      {title}
                    </Text>
                    <RadioMark checked={checked} disabled={disabled} />
                  </View>
                  {content}
                </>
              )}
            </Pressable>
          );
        }
      )}
    </View>
  );
}

export function ChooseNote({
  icon = Info,
  children,
}: {
  readonly icon?: IconComponent;
  readonly children: string;
}) {
  return (
    <View style={styles.note}>
      <Icon icon={icon} size={16} color={color.action} />
      <Text variant="hint" tone="muted" style={styles.noteText}>
        {children}
      </Text>
    </View>
  );
}

const styles = StyleSheet.create({
  note: {
    alignItems: "flex-start",
    flexDirection: "row",
    gap: space.sm,
    marginTop: space.md,
  },
  noteText: { flex: 1 },

  group: { gap: space.sm },
  row: { flexDirection: "row" },
  rowCard: { flex: 1, minWidth: 0 },
  card: {
    alignItems: "stretch",
    borderRadius: radius.group,
    flexDirection: "column",
    gap: space.xxs,
    overflow: "hidden",
  },
  illustratedCard: { gap: space.sm, minHeight: 148 },
  thumbnailCard: {
    alignItems: "center",
    flexDirection: "row",
    gap: space.md,
  },
  thumbnail: { height: 70, width: 86 },
  thumbnailText: { flex: 1, gap: space.xxs, minWidth: 0 },
  heading: {
    alignItems: "flex-start",
    flexDirection: "row",
    gap: space.md,
    justifyContent: "space-between",
  },
  title: { flexShrink: 1 },
  disabledTitle: { color: color.disabledInk },
  artFrame: {
    alignItems: "flex-end",
    bottom: 0,
    justifyContent: "center",
    left: "46%",
    position: "absolute",
    right: 0,
    top: 0,
  },
  art: { height: "100%", maxWidth: "100%", width: undefined },
});
