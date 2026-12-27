import ChevronDown from "lucide-react-native/icons/chevron-down";
import ChevronUp from "lucide-react-native/icons/chevron-up";
import { useState } from "react";
import { Pressable, StyleSheet, useWindowDimensions, View } from "react-native";
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import { Icon } from "../../ui/icon";
import { Skeleton, SkeletonGroup } from "../../ui/skeleton";
import { Text } from "../../ui/text";
import {
  color,
  fontVariation,
  radius,
  space,
  typeScale,
} from "../../ui/tokens";
import { useChoiceGroup } from "../../ui/use-choice-group";
import type { MeetingRoomStartChoice } from "../selection/meeting-room-selection";

const gap = space.sm;
/**
 * How many start chips share a row: four, as the board draws them, or fewer
 * when a time at the current font size wouldn't fit its chip. `width` is the
 * grid's measured width; zero before it is measured.
 */
export const startTimeColumns = (
  width: number,
  fontScale: number,
  maxColumns = 4
) => {
  if (width <= 0) return maxColumns;
  // "00:00" in tabular figures is about 3 em wide, plus the chip's padding.
  const chipWidth =
    3 * typeScale.bodyStrong.fontSize * fontScale + 2 * space.sm;
  const fits = Math.floor((width + gap) / (chipWidth + gap));
  return Math.min(maxColumns, Math.max(1, fits));
};

/**
 * The start times of the chosen date and length as an even grid of chips
 * (board 28): taken ones struck through and not selectable, the earlier and
 * later ones behind a disclosure that opens by itself when the chosen start
 * is one of them. Reads as a radio group.
 */
export function MeetingRoomStartTimes({
  label,
  daytime,
  outside,
  selected,
  onSelect,
  locale,
  maxColumns = 4,
}: {
  /** Names the group for assistive tech. */
  readonly label: string;
  readonly daytime: ReadonlyArray<MeetingRoomStartChoice>;
  /** The earlier and later starts, behind the disclosure. */
  readonly outside: ReadonlyArray<MeetingRoomStartChoice>;
  readonly selected: string | undefined;
  readonly onSelect: (startTime: string) => void;
  readonly locale: AppLocale;
  readonly maxColumns?: 2 | 4 | 5;
}) {
  const { chipWidth, setWidth } = useStartTimeGrid(maxColumns);
  const [opened, setOpened] = useState(false);
  const chosenOutside = outside.some(({ startTime }) => startTime === selected);
  const expanded = opened || chosenOutside;
  const shown = expanded
    ? [...daytime, ...outside].sort((first, second) =>
        first.startTime.localeCompare(second.startTime)
      )
    : daytime;
  // A chosen start taken meanwhile is no longer the chosen one.
  const chosen = shown.find(
    ({ startTime, taken }) => !taken && startTime === selected
  )?.startTime;
  const option = useChoiceGroup({
    options: shown.map(({ startTime, taken }) => ({
      value: startTime,
      disabled: taken,
    })),
    selected: chosen,
    onSelect: (startTime) => {
      if (startTime !== selected) onSelect(startTime);
    },
  });

  return (
    <View style={styles.stack}>
      <View
        role="radiogroup"
        aria-label={label}
        style={styles.grid}
        onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
      >
        {shown.map((choice) => {
          const checked = choice.startTime === chosen;
          return (
            <Pressable
              key={choice.startTime}
              {...option(choice.startTime)}
              aria-label={
                choice.taken
                  ? m.booking_meeting_room_taken_start(
                      { time: choice.startTime },
                      { locale }
                    )
                  : undefined
              }
              style={({ pressed }) => [
                styles.chip,
                maxColumns === 2 && styles.tallChip,
                { width: chipWidth },
                chipLook(choice.taken, checked),
                pressed && !checked && !choice.taken && styles.pressed,
              ]}
            >
              <Text
                numeric
                variant="bodyStrong"
                style={[
                  styles.time,
                  checked && styles.checkedTime,
                  choice.taken && styles.takenTime,
                ]}
              >
                {choice.startTime}
              </Text>
            </Pressable>
          );
        })}
      </View>
      {outside.length > 0 && !chosenOutside && (
        <Pressable
          role="button"
          aria-expanded={expanded}
          onPress={() => setOpened(!expanded)}
          style={({ pressed }) => [styles.more, pressed && styles.morePressed]}
        >
          <Icon
            icon={expanded ? ChevronUp : ChevronDown}
            size={18}
            color={color.action}
          />
          <Text variant="label" tone="action" style={styles.moreText}>
            {expanded
              ? m.booking_meeting_room_fewer_times({}, { locale })
              : m.booking_meeting_room_more_times({}, { locale })}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

/** Placeholder chips keep the time grid's columns and row height while starts load. */
export function MeetingRoomStartTimesSkeleton({
  label,
  maxColumns = 4,
}: {
  readonly label: string;
  readonly maxColumns?: 2 | 4 | 5;
}) {
  const { chipWidth, setWidth } = useStartTimeGrid(maxColumns);
  return (
    <SkeletonGroup label={label}>
      <View
        style={styles.grid}
        onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}
      >
        {Array.from({ length: 24 }, (_, index) => `start-${index}`).map(
          (key) => (
            <Skeleton
              key={key}
              width={chipWidth}
              height={
                maxColumns === 2
                  ? styles.tallChip.minHeight
                  : styles.chip.minHeight
              }
              radius={radius.tile}
            />
          )
        )}
      </View>
    </SkeletonGroup>
  );
}

// Web layout reports whole pixels even for fractional tracks. Reserve
// the rounding error before dividing so the last chip stays on its row.
export const startTimeChipWidth = (width: number, columns: number) =>
  Math.floor(((width - 0.5 - gap * (columns - 1)) / columns) * 2) / 2;

function useStartTimeGrid(maxColumns: number) {
  const { fontScale } = useWindowDimensions();
  const [width, setWidth] = useState(0);
  const columns = startTimeColumns(width, fontScale, maxColumns);
  const chipWidth =
    width > 0
      ? startTimeChipWidth(width, columns)
      : (`${100 / maxColumns - 3}%` as const);
  return { chipWidth, setWidth };
}

const chipLook = (taken: boolean, checked: boolean) => {
  if (taken) return styles.taken;
  return checked ? styles.checked : styles.free;
};

const styles = StyleSheet.create({
  stack: { rowGap: space.md },
  grid: { columnGap: gap, flexDirection: "row", flexWrap: "wrap", rowGap: gap },
  chip: {
    alignItems: "center",
    borderRadius: radius.tile,
    justifyContent: "center",
    minHeight: 48,
    paddingHorizontal: space.xs,
    paddingVertical: space.sm,
  },
  tallChip: { minHeight: 64 },
  free: {
    backgroundColor: color.surface,
    borderColor: color.field,
    borderWidth: 1,
  },
  checked: {
    backgroundColor: color.action,
    boxShadow: "0 4px 10px -6px rgba(150, 48, 4, 0.8)",
  },
  taken: { backgroundColor: color.sunken },
  pressed: { backgroundColor: color.pressed },
  time: { textAlign: "center" },
  checkedTime: { color: color.white },
  takenTime: {
    color: color.disabledInk,
    fontVariationSettings: fontVariation(500),
    fontWeight: "500",
    textDecorationLine: "line-through",
  },
  more: {
    alignItems: "center",
    columnGap: 6,
    flexDirection: "row",
    justifyContent: "center",
    minHeight: 48,
  },
  morePressed: { opacity: 0.7 },
  moreText: { flexShrink: 1, textAlign: "center" },
});
