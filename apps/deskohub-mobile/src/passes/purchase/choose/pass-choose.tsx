import type {
  CustomerMonitorOption,
  CustomerPassCatalog,
  CustomerPassTier,
  CustomerUnlimitedStartDates,
} from "@deskohub/workspace-customer-api";
import { StyleSheet, View } from "react-native";
import { tierArtwork } from "../../../booking/family/cowork-tier-cards";
import type { CoworkDayHours } from "../../../booking/selection/cowork-selection";
import { BookingSectionHeading } from "../../../booking/ui/booking-section-heading";
import { formatPragueTime } from "../../../booking/ui/prague-date-format";
import type { AppLocale } from "../../../i18n/app-locale";
import { m } from "../../../i18n/messages";
import { formatMoney } from "../../../i18n/money-format";
import { Text } from "../../../ui/text";
import { color, radius, space } from "../../../ui/tokens";
import { ChooseCards } from "./choose-cards";
import { EntryPackChoices } from "./entry-pack-choices";
import { availableStarts, UnlimitedChoices } from "./unlimited-choices";

export type PassChooseSelection = {
  tier: CustomerPassTier;
  size: 5 | 10;
  startDate?: string;
  coffee: boolean;
  monitorOption?: CustomerMonitorOption;
};

type PassChooseProps = {
  readonly kind: "entry-pack" | "unlimited";
  readonly catalog: CustomerPassCatalog;
  readonly dates?: CustomerUnlimitedStartDates;
  readonly datesFailed?: boolean;
  readonly openSpaceDayHours?: CoworkDayHours;
  readonly selection: PassChooseSelection;
  /** Shows the selection without letting it change. */
  readonly disabled?: boolean;
  readonly onChange: (patch: Partial<PassChooseSelection>) => void;
  readonly locale: AppLocale;
};

const tierNames = {
  "open-space": m.pass_choose_open_space,
  "reserved-desk": m.pass_choose_reserved_desk,
  "reserved-desk-workstation": m.pass_choose_workstation,
} satisfies Record<CustomerPassTier, unknown>;

export const passTierName = (tier: CustomerPassTier, locale: AppLocale) =>
  tierNames[tier]({}, { locale });

const tiers: readonly CustomerPassTier[] = [
  "open-space",
  "reserved-desk",
  "reserved-desk-workstation",
];

const bookingTier = (tier: CustomerPassTier) =>
  tier === "open-space" ? "open-space" : "reserved-desk";

const openSpacePassDescription = (
  dayHours: CoworkDayHours | undefined,
  locale: AppLocale
) => {
  if (dayHours?.endsAt === undefined) {
    return m.pass_choose_open_space_description_all_day({}, { locale });
  }
  const until = formatPragueTime(dayHours.endsAt, locale);
  return m.pass_choose_open_space_description({ until }, { locale });
};

export function PassChoose({
  kind,
  catalog,
  dates,
  datesFailed = false,
  openSpaceDayHours,
  selection,
  disabled = false,
  onChange,
  locale,
}: PassChooseProps) {
  if (kind === "entry-pack") {
    return (
      <EntryPackChoices
        catalog={catalog}
        selection={selection}
        disabled={disabled}
        onChange={onChange}
        locale={locale}
        {...(openSpaceDayHours && { openSpaceDayHours })}
      />
    );
  }

  const label = m.booking_cowork_tier_heading({}, { locale });
  const tierOptions = tiers.flatMap((tier) => {
    const unlimited = catalog.unlimited.find(
      (offer) => offer.product.tier === tier
    );
    if (unlimited === undefined) return [];

    const description = {
      "open-space": openSpacePassDescription(openSpaceDayHours, locale),
      "reserved-desk": m.pass_choose_reserved_desk_description({}, { locale }),
      "reserved-desk-workstation": m.pass_choose_workstation_description(
        {},
        { locale }
      ),
    }[tier];
    return [
      {
        value: tier,
        label: passTierName(tier, locale),
        artwork: tierArtwork(
          bookingTier(tier),
          tier === "reserved-desk-workstation"
        ),
        content: (
          <>
            <View style={[styles.pricePanel, disabled && styles.onDisabled]}>
              <Text variant="hint" tone="muted">
                <Text variant="dialogTitle" tone="positive" numeric>
                  {formatMoney(unlimited.price, locale)}
                </Text>
                {` ${m.pass_choose_price_period({ days: unlimited.validityDays }, { locale })}`}
              </Text>
            </View>
            <Text
              variant="bodySmall"
              tone="muted"
              style={styles.tierDescription}
            >
              <Text
                style={[
                  styles.descriptionHighlight,
                  disabled && styles.onDisabled,
                ]}
              >
                {description}
              </Text>
            </Text>
          </>
        ),
      },
    ];
  });

  const selectTier = (tier: CustomerPassTier) => {
    const startDate = selection.startDate;
    const unavailable =
      dates &&
      startDate &&
      (startDate < dates.today ||
        (startDate <= dates.lastStartDate &&
          !availableStarts(dates, tier).has(startDate)));
    onChange({
      tier,
      startDate: unavailable ? undefined : startDate,
      monitorOption: undefined,
      coffee: tier === "open-space" && selection.coffee,
    });
  };

  return (
    <>
      <BookingSectionHeading title={label} first />
      <ChooseCards
        label={label}
        options={tierOptions}
        selected={selection.tier}
        disabled={disabled}
        onSelect={selectTier}
      />
      <UnlimitedChoices
        catalog={catalog}
        dates={dates}
        datesFailed={datesFailed}
        selection={selection}
        disabled={disabled}
        onChange={onChange}
        locale={locale}
      />
    </>
  );
}

export type PassOptionProps = Pick<
  PassChooseProps,
  "catalog" | "selection" | "disabled" | "onChange" | "locale"
>;

const styles = StyleSheet.create({
  pricePanel: {
    alignSelf: "flex-start",
    backgroundColor: color.surface,
    borderRadius: radius.tile,
    maxWidth: "100%",
    paddingHorizontal: space.sm,
    paddingVertical: space.xs,
  },
  tierDescription: { alignSelf: "flex-start", maxWidth: "62%" },
  descriptionHighlight: { backgroundColor: color.surface },
  // The text covers the artwork with the disabled card's own colour.
  onDisabled: { backgroundColor: color.disabledField },
});
