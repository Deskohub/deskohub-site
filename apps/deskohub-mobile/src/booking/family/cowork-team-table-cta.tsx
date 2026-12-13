import { formatDisjunctiveList } from "@deskohub/i18n";
import ArrowRight from "lucide-react-native/icons/arrow-right";
import { Platform, Pressable, StyleSheet, View } from "react-native";
import Svg, { Path } from "react-native-svg";
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import { formatMoney } from "../../i18n/money-format";
import { Icon, iconHiddenProps } from "../../ui/icon";
import { Text } from "../../ui/text";
import { color, radius, space, touchTarget } from "../../ui/tokens";
import { TeamTableIllustration } from "../ui/space-illustration";
import type { TeamTableOfferSummary } from "./team-table-offerings";

function ChairIcon({
  size,
  stroke,
}: {
  readonly size: number;
  readonly stroke: string;
}) {
  return (
    <Svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      {...iconHiddenProps(Platform.OS)}
    >
      <Path
        d="M6 2l1.5 11"
        stroke={stroke}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d="M7.5 13h9.5"
        stroke={stroke}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d="M7.5 13v10"
        stroke={stroke}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d="M17 13v10"
        stroke={stroke}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <Path
        d="M7.5 18h9.5"
        stroke={stroke}
        strokeWidth={2}
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </Svg>
  );
}

export function CoworkTeamTableCta({
  locale,
  summary,
  onPress,
}: {
  readonly locale: AppLocale;
  readonly summary: TeamTableOfferSummary;
  readonly onPress: () => void;
}) {
  const seatList = formatDisjunctiveList(
    summary.seatCounts.map(String),
    locale
  );
  const heading = m.booking_cowork_team_table_heading({}, { locale });
  const fromPrice = m.booking_cowork_team_table_from_price(
    { price: formatMoney(summary.minFirstHourPrice, locale) },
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
      <TeamTableIllustration placement="offer" />
      <View style={styles.leading}>
        <View style={styles.copy}>
          <Text variant="label" tone="default">
            {heading}
          </Text>
          <View style={styles.meta}>
            <View style={styles.seats}>
              <ChairIcon size={14} stroke={color.action} />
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
        <View style={styles.pill}>
          <Text variant="caption" tone="inverse" style={styles.pillText}>
            {actionLabel}
          </Text>
          <Icon icon={ArrowRight} size={14} color={color.surface} />
        </View>
      </View>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  strip: {
    marginTop: space.md,
    minHeight: touchTarget,
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    paddingHorizontal: space.sm,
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
    flex: 1,
    flexWrap: "wrap",
    justifyContent: "space-between",
  },
  copy: {
    flexShrink: 1,
    gap: 0,
  },
  meta: {
    flexDirection: "row",
    flexWrap: "wrap",
    alignItems: "baseline",
    gap: space.xs,
  },
  seats: {
    flexDirection: "row",
    alignItems: "baseline",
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
    maxWidth: "100%",
  },
  pillText: {
    flexShrink: 1,
    fontWeight: "600",
  },
});
