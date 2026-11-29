import Armchair from "lucide-react-native/icons/armchair";
import ArrowRight from "lucide-react-native/icons/arrow-right";
import Table2 from "lucide-react-native/icons/table-2";
import { Pressable, StyleSheet, View } from "react-native";
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import { formatMoney } from "../../i18n/money-format";
import { Icon } from "../../ui/icon";
import { Text } from "../../ui/text";
import { color, radius, space, touchTarget } from "../../ui/tokens";
import type { TeamTableOfferSummary } from "./team-table-offerings";

export function CoworkTeamTableCta({
  locale,
  summary,
  onPress,
}: {
  readonly locale: AppLocale;
  readonly summary: TeamTableOfferSummary;
  readonly onPress: () => void;
}) {
  const seatList = summary.seatCounts.join(", ");
  const heading = m.booking_cowork_team_table_heading({}, { locale });
  const fromPrice = m.booking_cowork_team_table_from_price(
    { price: formatMoney(summary.minBasePrice, locale) },
    { locale }
  );
  const seatsLabel = m.booking_cowork_team_table_seats_label(
    { seats: seatList },
    { locale }
  );
  const actionLabel = m.booking_checkout_line_team_table({}, { locale });

  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${heading}. ${seatsLabel}, ${fromPrice}. ${actionLabel}`}
      onPress={onPress}
      style={({ pressed }) => [styles.strip, pressed && styles.stripPressed]}
      testID="cowork-team-table-cta"
    >
      <View style={styles.leading}>
        <Icon icon={Table2} size={20} color={color.action} />
        <View style={styles.copy}>
          <Text variant="label" tone="default">
            {heading}
          </Text>
          <View style={styles.meta}>
            <View style={styles.seats}>
              <Icon icon={Armchair} size={14} color={color.action} />
              <Text variant="caption" tone="muted">
                {seatList}
              </Text>
            </View>
            <Text variant="caption" tone="muted" aria-hidden>
              ·
            </Text>
            <Text variant="caption" tone="muted">
              {fromPrice}
            </Text>
          </View>
        </View>
      </View>

      <View style={styles.pill}>
        <Text variant="caption" tone="inverse" style={styles.pillText}>
          {actionLabel}
        </Text>
        <Icon icon={ArrowRight} size={14} color={color.surface} />
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  strip: {
    marginTop: space.md,
    minHeight: touchTarget,
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    paddingHorizontal: space.md,
    paddingVertical: space.sm,
    borderRadius: radius.group,
    borderWidth: 1,
    borderColor: color.warning,
    backgroundColor: color.warningTint,
  },
  stripPressed: {
    opacity: 0.9,
  },
  leading: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    flexShrink: 1,
    minWidth: 160,
  },
  copy: {
    flexShrink: 1,
    gap: 2,
  },
  meta: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "center",
    gap: space.xs,
  },
  seats: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
  },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
    borderRadius: radius.pill,
    backgroundColor: color.action,
    flexShrink: 0,
  },
  pillText: {
    fontWeight: "600",
  },
});
