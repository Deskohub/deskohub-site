import { StyleSheet, View } from "react-native";
import { BookingSectionHeading } from "../../booking/ui/booking-section-heading";
import { MonthCalendarSkeleton } from "../../booking/ui/month-calendar";
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import { radioCardStyle } from "../../ui/radio-card";
import { Skeleton, SkeletonGroup } from "../../ui/skeleton";
import { color, radius, space, touchTarget, typeScale } from "../../ui/tokens";
import { contentColumnWidth, useViewport, wideGutter } from "../../ui/viewport";
import type {
  PassPurchaseSelection,
  PurchaseKind,
} from "./pass-purchase-selection";

export function PassPurchaseSkeleton({
  kind,
  locale,
  selection,
}: {
  readonly kind: PurchaseKind;
  readonly locale: AppLocale;
  readonly selection: PassPurchaseSelection;
}) {
  const label = m.pass_purchase_loading({}, { locale });
  const { availableWidth, fontScale, isWide } = useViewport();
  if (kind === "entry-pack") {
    return (
      <EntryPackSkeleton label={label} locale={locale} selection={selection} />
    );
  }
  const gutter = isWide ? wideGutter : space.gutter;
  const columnWidth = Math.min(
    availableWidth,
    contentColumnWidth.wide + 2 * wideGutter
  );
  const cardInnerWidth = Math.max(
    0,
    columnWidth - 2 * gutter - 2 * (space.lg - 1)
  );
  const descriptionWidth = cardInnerWidth * 0.62;
  const averageCharacterWidth = typeScale.bodySmall.fontSize * fontScale * 0.52;
  const charactersPerLine = Math.max(
    1,
    descriptionWidth / averageCharacterWidth
  );
  const openDescription = m.pass_choose_open_space_description_all_day(
    {},
    { locale }
  );
  const reservedDescription = m.pass_choose_reserved_desk_description(
    {},
    { locale }
  );
  const openDescriptionWidths = placeholderLineWidths(
    openDescription.length,
    charactersPerLine
  );
  const reservedDescriptionWidths = placeholderLineWidths(
    reservedDescription.length,
    charactersPerLine
  );
  const descriptionHeight = Math.round(
    typeScale.bodySmall.lineHeight * fontScale * 0.8
  );
  const descriptionGap = Math.round(
    typeScale.bodySmall.lineHeight * fontScale * 0.2
  );
  return (
    <SkeletonGroup label={label}>
      <View style={styles.group}>
        <BookingSectionHeading
          first
          title={m.booking_cowork_tier_heading({}, { locale })}
        />
        <View style={styles.choices}>
          {(["open-space", "reserved-desk"] as const).map((tier) => (
            <TierCard
              key={tier}
              descriptionWidths={
                tier === "open-space"
                  ? openDescriptionWidths
                  : reservedDescriptionWidths
              }
              descriptionHeight={descriptionHeight}
              descriptionGap={descriptionGap}
              selected={tier === selection.tier}
            />
          ))}
        </View>
        <View style={styles.group}>
          <BookingSectionHeading
            title={m.pass_choose_start_date({}, { locale })}
          />
          <MonthCalendarSkeleton
            label={label}
            locale={locale}
            date={selection.startDate}
          />
          {selection.tier === "open-space" && (
            <View
              style={[
                radioCardStyle({
                  checked: false,
                  disabled: false,
                  pressed: false,
                }),
                styles.choiceCard,
              ]}
            >
              <View style={styles.between}>
                <Skeleton width="58%" height={18} />
                <Skeleton width={46} height={28} radius={14} />
              </View>
            </View>
          )}
          {selection.tier === "reserved-desk-workstation" && (
            <View style={styles.group}>
              {[0, 1].map((monitor) => (
                <View
                  key={monitor}
                  style={[
                    radioCardStyle({
                      checked: false,
                      disabled: false,
                      pressed: false,
                    }),
                    styles.choiceCard,
                  ]}
                >
                  <Skeleton width="48%" height={18} />
                  <Skeleton width="70%" height={13} />
                </View>
              ))}
            </View>
          )}
        </View>
      </View>
    </SkeletonGroup>
  );
}

/**
 * The entry pack's choice while the catalog loads: the two size cards side
 * by side, the seat cards with their thumbnails, and the Open Space rules.
 */
function EntryPackSkeleton({
  label,
  locale,
  selection,
}: {
  readonly label: string;
  readonly locale: AppLocale;
  readonly selection: PassPurchaseSelection;
}) {
  const { availableWidth, fontScale, isWide } = useViewport();
  const gutter = isWide ? wideGutter : space.gutter;
  const sizeCardWidth = (availableWidth - 2 * gutter - space.sm) / 2;
  const row = sizeCardWidth / fontScale >= 140;
  const line = (variant: "headline" | "bodySmall" | "subhead") =>
    Math.round(typeScale[variant].lineHeight * fontScale * 0.8);
  return (
    <SkeletonGroup label={label}>
      <BookingSectionHeading
        first
        title={m.pass_choose_pack_heading({}, { locale })}
      />
      <View style={[styles.choices, row && styles.row]}>
        {[5, 10].map((size) => (
          <View
            key={size}
            style={[
              radioCardStyle({
                checked: size === selection.size,
                disabled: false,
                pressed: false,
              }),
              styles.sizeCard,
              row && styles.rowCard,
            ]}
          >
            <View style={styles.between}>
              <Skeleton width="62%" height={line("headline")} />
              <Skeleton width={20} height={20} radius={10} />
            </View>
            <Skeleton width="70%" height={line("bodySmall")} />
          </View>
        ))}
      </View>
      <BookingSectionHeading
        title={m.booking_cowork_tier_heading({}, { locale })}
      />
      <View style={styles.choices}>
        {(
          ["open-space", "reserved-desk", "reserved-desk-workstation"] as const
        ).map((tier) => {
          const checked = tier === selection.tier;
          return (
            <View
              key={tier}
              style={[
                radioCardStyle({ checked, disabled: false, pressed: false }),
                styles.seatCard,
                { paddingLeft: space.sm - (checked ? 2 : 1) },
              ]}
            >
              <Skeleton width={86} height={70} radius={space.sm} />
              <View style={styles.seatText}>
                <Skeleton width="64%" height={line("headline")} />
                <Skeleton width="56%" height={line("bodySmall")} />
                <Skeleton width="44%" height={line("subhead")} />
              </View>
              <Skeleton width={20} height={20} radius={10} />
            </View>
          );
        })}
      </View>
      {selection.tier === "open-space" && (
        <View style={styles.rules}>
          <Skeleton width="72%" height={line("bodySmall")} />
        </View>
      )}
    </SkeletonGroup>
  );
}

const placeholderLineWidths = (
  textLength: number,
  charactersPerLine: number
): ReadonlyArray<`${number}%`> => {
  const lineCount = Math.max(1, Math.ceil(textLength / charactersPerLine));
  const finalLine = textLength - charactersPerLine * (lineCount - 1);
  const finalLinePercent = Math.min(
    100,
    Math.max(16, Math.round((finalLine / charactersPerLine) * 100))
  );
  return [
    ...Array.from({ length: lineCount - 1 }, () => "100%" as const),
    `${finalLinePercent}%`,
  ];
};

function TierCard({
  descriptionWidths,
  descriptionGap,
  descriptionHeight,
  selected,
}: {
  readonly descriptionWidths: ReadonlyArray<`${number}%`>;
  readonly descriptionGap: number;
  readonly descriptionHeight: number;
  readonly selected: boolean;
}) {
  return (
    <View
      style={[
        radioCardStyle({ checked: selected, disabled: false, pressed: false }),
        styles.tierCard,
      ]}
    >
      <View style={styles.art}>
        <Skeleton width="76%" height={74} radius={space.sm} />
      </View>
      <View style={styles.tierCopy}>
        <View style={styles.between}>
          <Skeleton width="55%" height={20} />
          <Skeleton width={20} height={20} radius={10} />
        </View>
        <View style={styles.price}>
          <Skeleton width="74%" height={18} />
        </View>
        <View style={[styles.description, { gap: descriptionGap }]}>
          {descriptionWidths.map((line, index) => (
            // biome-ignore lint/suspicious/noArrayIndexKey: fixed skeleton lines never reorder
            <Skeleton key={index} width={line} height={descriptionHeight} />
          ))}
        </View>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  group: { gap: space.md },
  choices: { gap: space.sm },
  tierCard: {
    alignItems: "stretch",
    flexDirection: "column",
    gap: space.sm,
    minHeight: 148,
    overflow: "hidden",
  },
  art: {
    alignItems: "center",
    justifyContent: "center",
    bottom: 0,
    left: "46%",
    position: "absolute",
    right: 0,
    top: 0,
  },
  tierCopy: { gap: space.sm },
  price: {
    alignSelf: "flex-start",
    backgroundColor: color.surface,
    borderRadius: radius.tile,
    maxWidth: 240,
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
    width: "60%",
  },
  description: {
    alignSelf: "flex-start",
    maxWidth: "62%",
    width: "62%",
  },
  between: {
    alignItems: "center",
    flexDirection: "row",
    justifyContent: "space-between",
  },
  choiceCard: { gap: space.sm },
  row: { flexDirection: "row" },
  rowCard: { flex: 1, minWidth: 0 },
  sizeCard: {
    alignItems: "stretch",
    borderRadius: radius.group,
    flexDirection: "column",
    gap: space.xxs,
  },
  seatCard: {
    alignItems: "center",
    borderRadius: radius.group,
    flexDirection: "row",
    gap: space.md,
  },
  seatText: { flex: 1, gap: space.xs },
  rules: { justifyContent: "center", minHeight: touchTarget },
});
