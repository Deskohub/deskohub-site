import { formatDisjunctiveList } from "@deskohub/i18n";
import type {
  CustomerBookableCoworkTier,
  CustomerBookableDates,
  CustomerPassCatalog,
  CustomerTeamTableOfferings,
} from "@deskohub/workspace-customer-api";
import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";
import CalendarDays from "lucide-react-native/icons/calendar-days";
import ChevronRight from "lucide-react-native/icons/chevron-right";
import type { ReactNode } from "react";
import { useState } from "react";
import {
  Image,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
} from "react-native";
import type { AppLocale } from "../../i18n/app-locale";
import { m } from "../../i18n/messages";
import { formatMoney } from "../../i18n/money-format";
import { BottomSheet } from "../../ui/bottom-sheet";
import { Icon } from "../../ui/icon";
import { SectionHeader } from "../../ui/list";
import { Skeleton, SkeletonGroup } from "../../ui/skeleton";
import { Text } from "../../ui/text";
import { color, radius, shadow, space, touchTarget } from "../../ui/tokens";
import { contentColumnWidth, useViewport, wideGutter } from "../../ui/viewport";
import { bookingAvailabilityAtom } from "../data/booking-queries";
import type { DateChoice } from "../selection/booking-selection";
import { coworkDayQuery } from "../selection/cowork-selection";
import { addDays, type PragueDate } from "../selection/prague-date";
import { MonthCalendar, MonthCalendarSkeleton } from "../ui/month-calendar";
import { formatShortPragueDate } from "../ui/prague-date-format";
import { SpaceIllustration } from "../ui/space-illustration";
import { advertisedPriceOn } from "./advertised-price";
import { tierArtwork, tierDescription } from "./cowork-tier-cards";
import {
  type SpaceCard,
  spaceCardIncludesDate,
  spaceCardIsSoldOut,
} from "./space-chooser";
import {
  teamTableCapacities,
  teamTableOfferSummary,
} from "./team-table-offerings";

const availableOn = (range: CustomerBookableDates, date: string) =>
  range.earliest <= date && date <= range.latest;

const dateChoice = (
  today: PragueDate,
  ranges: ReadonlyArray<CustomerBookableDates>
): DateChoice | undefined => {
  if (ranges.length === 0) return undefined;
  const firstDay = ranges.reduce(
    (first, { earliest: date }) => (date < first ? date : first),
    ranges[0]?.earliest ?? ""
  );
  const latest = ranges.reduce(
    (last, { latest: date }) => (date > last ? date : last),
    ranges[0]?.latest ?? ""
  );
  const earliest = firstDay < today ? today : firstDay;
  if (earliest > latest) return undefined;
  const unavailable = new Set<string>();
  for (
    let date: PragueDate = earliest;
    date <= latest;
    date = addDays(date, 1)
  ) {
    if (!ranges.some((range) => availableOn(range, date)))
      unavailable.add(date);
  }
  return { earliest, latest, unavailable };
};

const unitText = (card: SpaceCard, locale: AppLocale) => {
  switch (card.unit.kind) {
    case "day":
      return m.booking_tier_price_per_day({}, { locale });
    case "day-one-seat":
      return m.booking_price_unit_per_day_one_seat({}, { locale });
    case "hour":
      return m.booking_space_per_hour({}, { locale });
    case "length":
      return m.booking_space_per_length(
        { length: card.unit.label },
        { locale }
      );
  }
};

function useSpaceLayout() {
  const { availableWidth, fontScale, isWide } = useViewport();
  const { height } = useWindowDimensions();
  const contentWidth = Math.min(
    Math.max(0, availableWidth - 2 * (isWide ? wideGutter : space.gutter)),
    contentColumnWidth.wide
  );
  const sideBySide =
    isWide && (contentWidth - space.lg) / (2 * fontScale) >= 300;
  return {
    availableWidth,
    fontScale,
    sideBySide,
    expanded: sideBySide && height >= 700,
  };
}

export function spaceDates(
  today: PragueDate,
  cards: ReadonlyArray<SpaceCard>,
  teamTable?: CustomerTeamTableOfferings
) {
  return dateChoice(today, [
    ...cards.map(({ dates }) => dates),
    ...(teamTable ? [teamTable.bookableDates] : []),
  ]);
}

export function includesDay(dates: DateChoice | undefined, day: PragueDate) {
  return (
    dates !== undefined &&
    day >= dates.earliest &&
    day <= dates.latest &&
    !dates.unavailable.has(day)
  );
}

export function SpaceCalendar({
  locale,
  dates,
  date,
  onDateChange,
  today,
}: {
  readonly locale: AppLocale;
  readonly dates: DateChoice;
  readonly date: PragueDate | undefined;
  readonly onDateChange: (day: PragueDate) => void;
  readonly today: PragueDate;
}) {
  return (
    <MonthCalendar
      label={m.booking_browse_date_label({}, { locale })}
      locale={locale}
      dates={dates}
      selected={date}
      onSelect={onDateChange}
      today={today}
      previousMonthLabel={m.booking_calendar_previous_month({}, { locale })}
      nextMonthLabel={m.booking_calendar_next_month({}, { locale })}
      unavailableLabel={m.booking_calendar_unavailable_day({}, { locale })}
    />
  );
}

/** Date shortcuts and the spaces a customer can open from the Book tab. */
export function SpaceCards({
  cards,
  locale,
  today,
  date,
  onDateChange,
  readCoworkAvailability = false,
  onOpen,
  teamTable,
  onOpenTeamTable,
}: {
  readonly cards: ReadonlyArray<SpaceCard>;
  readonly locale: AppLocale;
  readonly today: PragueDate;
  readonly date: PragueDate;
  readonly onDateChange?: (date: PragueDate) => void;
  readonly readCoworkAvailability?: boolean;
  readonly onOpen: (card: SpaceCard, date: PragueDate) => void;
  readonly teamTable?: CustomerTeamTableOfferings;
  readonly onOpenTeamTable?: (date: PragueDate) => void;
}) {
  const layout = useSpaceLayout();
  const dates = spaceDates(today, cards, teamTable);
  const split = !!onDateChange && dates !== undefined && layout.expanded;
  const sideBySide = layout.sideBySide && !split;
  const tomorrow = addDays(today, 1);
  const rooms = cards.filter(({ section }) => section === "rooms");
  const cowork = cards.filter(({ section }) => section === "cowork");
  const capacities = teamTable ? teamTableCapacities(teamTable.offerings) : [];
  const teamSummary = teamTableOfferSummary(teamTable?.offerings ?? [], date);
  const teamAvailable =
    teamSummary !== undefined &&
    teamTable !== undefined &&
    availableOn(teamTable.bookableDates, date);
  return (
    <View style={[styles.sections, split && styles.sideBySide]}>
      {onDateChange && (
        <View style={[styles.sections, split && styles.sectionSide]}>
          {split && (
            <SectionHeader first title={formatShortPragueDate(date, locale)} />
          )}
          <View style={styles.dateRow}>
            <View
              style={[
                styles.dateChoices,
                layout.fontScale > 1.3 && styles.fullWidth,
              ]}
              role="radiogroup"
              aria-label={m.booking_browse_date_label({}, { locale })}
            >
              <DateShortcut
                title={m.booking_calendar_legend_today({}, { locale })}
                date={formatDateShortcut(today, locale)}
                selected={date === today}
                disabled={!includesDay(dates, today)}
                onPress={() => onDateChange(today)}
              />
              <DateShortcut
                title={m.reservations_countdown_tomorrow({}, { locale })}
                date={formatDateShortcut(tomorrow, locale)}
                selected={date === tomorrow}
                disabled={!includesDay(dates, tomorrow)}
                onPress={() => onDateChange(tomorrow)}
              />
            </View>
            {!split && dates && (
              <CalendarPicker
                locale={locale}
                today={today}
                dates={dates}
                date={date}
                onDateChange={onDateChange}
              />
            )}
          </View>
          {split && (
            <SpaceCalendar
              locale={locale}
              today={today}
              dates={dates}
              date={includesDay(dates, date) ? date : undefined}
              onDateChange={onDateChange}
            />
          )}
        </View>
      )}
      <View
        style={[
          styles.sections,
          split && styles.sectionSide,
          sideBySide && styles.sideBySide,
        ]}
      >
        {cowork.length > 0 && (
          <SpaceSection
            title={m.booking_browse_cowork_heading({}, { locale })}
            first
            cards={cowork}
            date={date}
            locale={locale}
            onOpen={onOpen}
            sideBySide={sideBySide}
            readCoworkAvailability={readCoworkAvailability}
          />
        )}
        {(rooms.length > 0 || teamSummary !== undefined) && (
          <SpaceSection
            title={m.booking_browse_rooms_heading({}, { locale })}
            first={cowork.length === 0 || sideBySide}
            cards={rooms}
            date={date}
            locale={locale}
            onOpen={onOpen}
            sideBySide={sideBySide}
            readCoworkAvailability={readCoworkAvailability}
          >
            {teamSummary !== undefined && teamTable !== undefined && (
              <TeamTableCard
                locale={locale}
                offerings={capacities}
                summary={teamSummary}
                disabled={!teamAvailable}
                date={date}
                unavailableLabel={m.booking_browse_product_unavailable(
                  {},
                  { locale }
                )}
                onPress={() => onOpenTeamTable?.(date)}
              />
            )}
          </SpaceSection>
        )}
      </View>
    </View>
  );
}

export function CalendarPicker({
  locale,
  today,
  dates,
  date,
  onDateChange,
}: {
  readonly locale: AppLocale;
  readonly today: PragueDate;
  readonly dates: DateChoice;
  readonly date: PragueDate;
  readonly onDateChange: (day: PragueDate) => void;
}) {
  const [open, setOpen] = useState(false);
  const later = date > addDays(today, 1);
  const label = m.booking_browse_more_dates({}, { locale });
  return (
    <>
      <Pressable
        role="button"
        accessibilityLabel={
          later ? `${label}, ${formatShortPragueDate(date, locale)}` : label
        }
        accessibilityState={{ expanded: open }}
        onPress={() => setOpen(true)}
        style={({ pressed }) => [
          styles.calendarButton,
          later && styles.calendarSelected,
          pressed && styles.datePressed,
        ]}
      >
        <Icon icon={CalendarDays} size={20} color={color.navy} />
        <Text variant="label" style={styles.calendarLabel}>
          {later ? formatDateShortcut(date, locale) : label}
        </Text>
      </Pressable>
      <BottomSheet
        visible={open}
        title={m.booking_browse_date_label({}, { locale })}
        onDismiss={() => setOpen(false)}
      >
        {open && (
          <SpaceCalendar
            locale={locale}
            today={today}
            dates={dates}
            date={includesDay(dates, date) ? date : undefined}
            onDateChange={(day) => {
              setOpen(false);
              onDateChange(day);
            }}
          />
        )}
      </BottomSheet>
    </>
  );
}

function DateShortcut({
  title,
  date,
  selected,
  disabled,
  onPress,
}: {
  readonly title: string;
  readonly date: string;
  readonly selected: boolean;
  readonly disabled: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      role="radio"
      aria-checked={selected}
      aria-disabled={disabled}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.dateShortcut,
        selected && styles.dateSelected,
        disabled && !selected && styles.dateDisabled,
        pressed && !selected && styles.datePressed,
      ]}
    >
      <Text
        variant="caption"
        style={selected ? styles.selectedDateLabel : undefined}
      >
        {title}
      </Text>
      <Text
        variant="label"
        style={selected ? styles.selectedDateLabel : undefined}
      >
        {date}
      </Text>
    </Pressable>
  );
}

function SpaceSection({
  title,
  first,
  cards,
  date,
  locale,
  onOpen,
  sideBySide,
  readCoworkAvailability,
  children,
}: {
  readonly title: string;
  readonly first: boolean;
  readonly cards: ReadonlyArray<SpaceCard>;
  readonly date: PragueDate;
  readonly locale: AppLocale;
  readonly onOpen: (card: SpaceCard, date: PragueDate) => void;
  readonly sideBySide: boolean;
  readonly readCoworkAvailability: boolean;
  readonly children?: ReactNode;
}) {
  return (
    <View
      style={[
        styles.section,
        sideBySide && styles.sectionSide,
        !first && !sideBySide && styles.sectionGap,
      ]}
    >
      <SectionHeader title={title} first={first} />
      <View style={styles.cards}>
        {cards.map((card) => (
          <ProductCardAvailability
            key={card.id}
            card={card}
            date={date}
            locale={locale}
            onPress={() => onOpen(card, date)}
            readCoworkAvailability={readCoworkAvailability}
          />
        ))}
        {children}
      </View>
    </View>
  );
}

/** Reads cowork availability outside the pure product-card presentation. */
function ProductCardAvailability({
  card,
  date,
  locale,
  onPress,
  readCoworkAvailability,
}: {
  readonly card: SpaceCard;
  readonly date: PragueDate;
  readonly locale: AppLocale;
  readonly onPress: () => void;
  readonly readCoworkAvailability: boolean;
}) {
  if (
    !readCoworkAvailability ||
    card.tier === undefined ||
    !spaceCardIncludesDate(card, date)
  ) {
    return (
      <ProductCard card={card} date={date} locale={locale} onPress={onPress} />
    );
  }
  return (
    <CoworkProductCardAvailability
      card={card}
      tier={card.tier}
      date={date}
      locale={locale}
      onPress={onPress}
    />
  );
}

/** A missing, pending or failed read leaves the choice open for validation. */
function CoworkProductCardAvailability({
  card,
  tier,
  date,
  locale,
  onPress,
}: {
  readonly card: SpaceCard;
  readonly tier: CustomerBookableCoworkTier;
  readonly date: PragueDate;
  readonly locale: AppLocale;
  readonly onPress: () => void;
}) {
  const result = useAtomValue(
    bookingAvailabilityAtom({
      query: coworkDayQuery({ tier, stay: "day" })(date),
    })
  );
  const availability = AsyncResult.isSuccess(result) ? result.value : undefined;
  const soldOut = spaceCardIsSoldOut(card, date, availability);
  return (
    <ProductCard
      card={card}
      date={date}
      locale={locale}
      onPress={onPress}
      summaryMode={soldOut ? "full" : "description"}
    />
  );
}

function ProductCard({
  card,
  date,
  locale,
  onPress,
  summaryMode,
}: {
  readonly card: SpaceCard;
  readonly date: PragueDate;
  readonly locale: AppLocale;
  readonly onPress: () => void;
  readonly summaryMode?: "full" | "description";
}) {
  const enabled = spaceCardIncludesDate(card, date);
  const name = card.name;
  let description =
    card.offering.family === "cowork"
      ? tierDescription(card.offering, locale)
      : "";
  if (description === "" && card.facts?.kind === "office-seats") {
    description = m.booking_browse_office_description(
      { count: card.facts.maximum },
      { locale }
    );
  }
  if (description === "" && card.facts?.kind === "catalog") {
    description = card.facts.text;
  }
  const amount = formatMoney(
    advertisedPriceOn(card.offering, date).price,
    locale
  );
  const soldOutLabel =
    summaryMode &&
    m.booking_cowork_tier_full(
      { date: formatShortPragueDate(date, locale) },
      { locale }
    );
  const detail = !!description && (
    <Text variant="bodySmall" tone="muted" style={styles.productDescription}>
      {description}
    </Text>
  );
  // Both labels contribute their wrapped height. The longer one sets the row height even before availability arrives.
  const summary = summaryMode ? (
    <View style={styles.summary}>
      <View
        style={[
          styles.summaryLabel,
          summaryMode !== "description" && styles.measure,
        ]}
        aria-hidden={summaryMode !== "description"}
      >
        {detail}
      </View>
      <View
        style={[
          styles.summaryLabel,
          styles.summaryOverlay,
          summaryMode !== "full" && styles.measure,
        ]}
        aria-hidden={summaryMode !== "full"}
      >
        <Text variant="caption" style={styles.soldOutText}>
          {soldOutLabel}
        </Text>
      </View>
    </View>
  ) : (
    detail
  );
  const label = [
    name,
    description,
    amount,
    unitText(card, locale),
    !enabled ? m.booking_browse_product_unavailable({}, { locale }) : undefined,
    summaryMode === "full" ? soldOutLabel : undefined,
  ]
    .filter(Boolean)
    .join(", ");
  return (
    <Pressable
      role="link"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !enabled }}
      disabled={!enabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.productCard,
        !enabled && styles.productDisabled,
        pressed && styles.productPressed,
      ]}
    >
      <ProductArtwork card={card} />
      <View style={styles.productCopy}>
        <Text variant="title" style={styles.productName}>
          {name}
        </Text>
        {summary}
        <View style={styles.priceLine}>
          <Text variant="bodyStrong" numeric style={styles.priceAmount}>
            {amount}
          </Text>
          <Text variant="hint" tone="muted" style={styles.priceUnit}>
            {unitText(card, locale)}
          </Text>
        </View>
        {!enabled && (
          <Text variant="caption" tone="muted">
            {m.booking_browse_product_unavailable({}, { locale })}
          </Text>
        )}
      </View>
      <Icon
        icon={ChevronRight}
        size={22}
        color={enabled ? color.action : color.ink3}
      />
    </Pressable>
  );
}

function ProductArtwork({ card }: { readonly card: SpaceCard }) {
  if (card.family === "cowork" && card.tier !== undefined) {
    const artwork = tierArtwork(card.tier, false);
    return (
      <View style={styles.artwork} aria-hidden>
        <Image
          source={artwork.source}
          resizeMode="contain"
          style={styles.image}
        />
      </View>
    );
  }
  return (
    <View style={styles.artwork} aria-hidden>
      <SpaceIllustration family={card.family} height={78} span="half" />
    </View>
  );
}

function TeamTableCard({
  locale,
  offerings,
  summary,
  disabled,
  date,
  unavailableLabel,
  onPress,
}: {
  readonly locale: AppLocale;
  readonly offerings: ReturnType<typeof teamTableCapacities>;
  readonly summary: NonNullable<ReturnType<typeof teamTableOfferSummary>>;
  readonly disabled: boolean;
  readonly date: PragueDate;
  readonly unavailableLabel: string;
  readonly onPress: () => void;
}) {
  const seats = formatDisjunctiveList(summary.seatCounts.map(String), locale);
  const name =
    offerings[0]?.name ?? m.booking_checkout_line_team_table({}, { locale });
  const description = m.booking_cowork_team_table_seats_label(
    { seats },
    { locale }
  );
  const price = m.booking_cowork_team_table_from_price(
    { price: formatMoney(summary.minFirstHourPrice, locale) },
    { locale }
  );
  return (
    <Pressable
      role="link"
      accessibilityLabel={[
        name,
        description,
        price,
        formatDateShortcut(date, locale),
        !disabled ? undefined : unavailableLabel,
      ]
        .filter(Boolean)
        .join(", ")}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      style={({ pressed }) => [
        styles.productCard,
        disabled && styles.productDisabled,
        pressed && styles.productPressed,
      ]}
    >
      <View style={styles.artwork} aria-hidden>
        <SpaceIllustration family="table" height={78} span="half" />
      </View>
      <View style={styles.productCopy}>
        <Text variant="title" style={styles.productName}>
          {name}
        </Text>
        <Text
          variant="bodySmall"
          tone="muted"
          style={styles.productDescription}
        >
          {description}
        </Text>
        <Text variant="bodyStrong" numeric style={styles.priceAmount}>
          {price}
        </Text>
        {disabled && (
          <Text variant="caption" tone="muted">
            {unavailableLabel}
          </Text>
        )}
      </View>
      <Icon
        icon={ChevronRight}
        size={22}
        color={disabled ? color.ink3 : color.action}
      />
    </Pressable>
  );
}

/** Skeleton cards match the grouped browse layout while its catalog loads. */
export function SpaceCardsSkeleton({
  label,
  offerCatalog,
  locale,
  showDates = true,
}: {
  readonly locale: AppLocale;
  readonly showDates?: boolean;
  readonly label: string;
  /** Only shown after the pass catalog confirms which offers are on sale. */
  readonly offerCatalog?: CustomerPassCatalog;
}) {
  const {
    availableWidth,
    fontScale,
    sideBySide: wide,
    expanded,
  } = useSpaceLayout();
  const split = showDates && expanded;
  const sideBySide = wide && !split;
  const offersSideBySide =
    availableWidth >= 2 * 286 * fontScale + 2 * wideGutter + space.md;
  return (
    <SkeletonGroup label={label}>
      <View style={styles.screenContent}>
        <View style={[styles.sections, split && styles.sideBySide]}>
          {showDates && (
            <View style={[styles.sections, split && styles.sectionSide]}>
              {split && <Skeleton width="42%" height={22} />}
              <View style={styles.dateRow}>
                <View
                  style={[
                    styles.dateChoices,
                    fontScale > 1.3 && styles.fullWidth,
                  ]}
                >
                  <DateSkeleton />
                  <DateSkeleton />
                </View>
                {!split && (
                  <View style={styles.calendarButton}>
                    <Skeleton width={20} height={20} />
                    <Skeleton width="70%" height={14} />
                  </View>
                )}
              </View>
              {split && <MonthCalendarSkeleton locale={locale} label={label} />}
            </View>
          )}
          <View
            style={[
              styles.sections,
              split && styles.sectionSide,
              sideBySide && styles.sideBySide,
            ]}
          >
            <View style={[styles.section, sideBySide && styles.sectionSide]}>
              <Skeleton width="42%" height={22} />
              <View style={styles.cards}>
                <ProductSkeleton />
                <ProductSkeleton />
              </View>
            </View>
            <View style={[styles.section, sideBySide && styles.sectionSide]}>
              <Skeleton width="48%" height={22} />
              <View style={styles.cards}>
                <ProductSkeleton />
                <ProductSkeleton />
                <ProductSkeleton />
              </View>
            </View>
          </View>
        </View>
        {offerCatalog !== undefined &&
          (offerCatalog.entryPacks.length > 0 ||
            offerCatalog.unlimited.length > 0) && (
            <View style={styles.offerSkeletons}>
              <Skeleton width="44%" height={22} />
              <PassOfferSkeletonContent
                catalog={offerCatalog}
                sideBySide={offersSideBySide}
              />
            </View>
          )}
      </View>
    </SkeletonGroup>
  );
}

/** Ticket and credential placeholders shown only when the catalog sells them. */
export function PassOfferSkeletonContent({
  catalog,
  sideBySide,
  withRule = false,
}: {
  readonly catalog: CustomerPassCatalog;
  readonly sideBySide: boolean;
  readonly withRule?: boolean;
}) {
  const { isWide } = useViewport();
  const hasEntryPack = catalog.entryPacks.length > 0;
  const hasUnlimited = catalog.unlimited.length > 0;
  if (!hasEntryPack && !hasUnlimited) return null;
  return (
    <View style={styles.passOfferSkeletons}>
      {withRule && (
        <View
          style={[
            styles.passOfferRule,
            { marginHorizontal: -(isWide ? wideGutter : space.gutter) },
          ]}
        />
      )}
      <View
        style={[styles.offerSkeletonCards, sideBySide && styles.sideBySide]}
      >
        {hasEntryPack && (
          <View
            style={[styles.entryOfferSkeleton, sideBySide && styles.offerSide]}
          >
            <View style={styles.entryOfferBodySkeleton}>
              <View>
                <Skeleton width="58%" height={19} />
                <Skeleton width="68%" height={13} />
              </View>
              <Skeleton width="42%" height={15} />
            </View>
            <View style={styles.offerStubSkeleton}>
              <Skeleton width="70%" height={22} />
              <Skeleton width="48%" height={11} />
            </View>
          </View>
        )}
        {hasUnlimited && (
          <View
            style={[
              styles.unlimitedOfferSkeleton,
              sideBySide && styles.offerSide,
            ]}
          >
            <View style={styles.unlimitedIssuerSkeleton}>
              <Skeleton width="35%" height={11} />
              <View style={styles.unlimitedRuleSkeleton} />
              <Skeleton width={28} height={4} radius={2} />
            </View>
            <View style={styles.unlimitedIdentitySkeleton}>
              <Skeleton width={38} height={38} radius={radius.tile} />
              <View style={styles.offerTextSkeleton}>
                <Skeleton width="54%" height={19} />
                <Skeleton width="72%" height={13} />
              </View>
            </View>
            <View style={styles.unlimitedFooterSkeleton}>
              <Skeleton width="40%" height={12} />
              <Skeleton width="28%" height={13} />
            </View>
          </View>
        )}
      </View>
    </View>
  );
}

function DateSkeleton() {
  return (
    <View style={styles.dateShortcut} aria-hidden>
      <Skeleton width="48%" height={10} />
      <Skeleton width="70%" height={14} />
    </View>
  );
}

function ProductSkeleton() {
  return (
    <View style={styles.productCard} aria-hidden>
      <Skeleton width={76} height={76} radius={radius.tile} />
      <View style={styles.skeletonCopy}>
        <Skeleton width="62%" height={17} />
        <Skeleton width="84%" height={13} />
        <Skeleton width="68%" height={15} />
      </View>
      <Skeleton width={18} height={18} radius={9} />
    </View>
  );
}

const styles = StyleSheet.create({
  screenContent: { gap: space.md },
  dateRow: { flexDirection: "row", gap: space.sm, flexWrap: "wrap" },
  calendarButton: {
    flexGrow: 1,
    flexBasis: "32%",
    minHeight: touchTarget,
    alignItems: "center",
    justifyContent: "center",
    gap: space.xs,
    padding: space.xs,
    borderRadius: radius.group,
    borderWidth: 1,
    borderColor: color.line,
    backgroundColor: color.surface,
    ...shadow.group,
  },
  calendarSelected: {
    borderColor: color.navy,
    backgroundColor: color.illustrationTint,
  },
  calendarLabel: { textAlign: "center" },
  fullWidth: { flexBasis: "100%" },
  dateChoices: {
    flexGrow: 2,
    flexBasis: "64%",
    flexDirection: "row",
    gap: space.xs,
    padding: space.xs,
    borderRadius: radius.group,
    backgroundColor: color.surface,
    borderColor: color.line,
    borderWidth: 1,
    ...shadow.group,
  },
  dateShortcut: {
    alignItems: "center",
    justifyContent: "center",
    flex: 1,
    gap: space.xxs,
    minHeight: 58,
    minWidth: touchTarget,
    paddingHorizontal: space.xs,
    borderRadius: radius.field,
  },
  dateSelected: { backgroundColor: color.navy },
  dateDisabled: { opacity: 0.4 },
  datePressed: { backgroundColor: color.pressed },
  selectedDateLabel: { color: color.surface, fontWeight: "700" },
  sections: { gap: space.md },
  sideBySide: { flexDirection: "row", alignItems: "flex-start" },
  section: { minWidth: 0, gap: space.sm },
  sectionSide: { flex: 1 },
  sectionGap: { marginTop: space.lg },
  cards: { gap: space.sm },
  productCard: {
    alignItems: "center",
    backgroundColor: color.surface,
    borderColor: color.line,
    borderRadius: radius.card,
    borderWidth: 1,
    flexDirection: "row",
    gap: space.md,
    minHeight: 100,
    minWidth: 0,
    overflow: "hidden",
    padding: space.sm,
    ...shadow.group,
  },
  productDisabled: { opacity: 0.55 },
  summary: { flexDirection: "row", alignItems: "center" },
  summaryLabel: { width: "100%", flexShrink: 0 },
  summaryOverlay: { marginStart: "-100%" },
  measure: { opacity: 0 },
  soldOutText: { color: color.dangerInk },
  productPressed: { backgroundColor: color.pressed },
  artwork: {
    alignItems: "center",
    backgroundColor: color.illustrationTint,
    borderRadius: radius.tile,
    height: 78,
    justifyContent: "center",
    overflow: "hidden",
    width: 78,
    flexShrink: 0,
  },
  image: { height: "100%", width: "100%" },
  productCopy: { flex: 1, gap: 1, minWidth: 0 },
  productName: { flexShrink: 1 },
  productDescription: { flexShrink: 1 },
  priceLine: {
    alignItems: "baseline",
    flexDirection: "row",
    flexWrap: "wrap",
    columnGap: 4,
  },
  priceAmount: { flexShrink: 1 },
  priceUnit: { flexShrink: 1 },
  skeletonCopy: { flex: 1, gap: space.xs },
  offerSkeletons: { gap: space.md, marginTop: space.lg },
  passOfferSkeletons: { gap: space.md },
  passOfferRule: {
    borderColor: color.offerRule,
    borderStyle: "dotted",
    borderTopWidth: 2,
    height: 2,
    marginBottom: space.sm,
  },
  offerSkeletonCards: { gap: space.md },
  offerSide: { flex: 1, minWidth: 0 },
  entryOfferSkeleton: {
    backgroundColor: color.ticketPaper,
    borderColor: color.ticketEdge,
    borderLeftColor: color.ticketAccent,
    borderRadius: radius.card,
    borderWidth: 1,
    flexDirection: "row",
    minHeight: 96,
    overflow: "hidden",
  },
  entryOfferBodySkeleton: {
    flex: 1,
    gap: space.sm,
    justifyContent: "space-between",
    paddingHorizontal: space.md,
    paddingVertical: space.md,
  },
  offerStubSkeleton: {
    alignItems: "center",
    backgroundColor: color.ticketStub,
    borderLeftColor: color.ticketPerforation,
    borderLeftWidth: 1,
    justifyContent: "center",
    paddingHorizontal: space.sm,
    paddingVertical: space.md,
    width: "27%",
  },
  unlimitedOfferSkeleton: {
    backgroundColor: color.credentialBase,
    borderColor: color.credentialEdge,
    borderRadius: radius.group,
    borderWidth: 1,
    gap: 6,
    justifyContent: "space-between",
    minHeight: 104,
    paddingHorizontal: space.md,
    paddingVertical: 10,
  },
  unlimitedIssuerSkeleton: {
    alignItems: "center",
    flexDirection: "row",
    gap: space.sm,
  },
  unlimitedRuleSkeleton: {
    backgroundColor: color.credentialLine,
    flex: 1,
    height: 1,
  },
  unlimitedIdentitySkeleton: {
    alignItems: "center",
    flexDirection: "row",
    gap: 10,
  },
  offerTextSkeleton: { flex: 1, gap: space.xs },
  unlimitedFooterSkeleton: {
    alignItems: "center",
    borderTopColor: color.credentialLine,
    borderTopWidth: 1,
    columnGap: space.sm,
    flexDirection: "row",
    justifyContent: "space-between",
    paddingTop: 6,
  },
});

const formatDateShortcut = (date: PragueDate, locale: AppLocale) =>
  new Intl.DateTimeFormat(locale, {
    day: "numeric",
    month: "short",
    timeZone: "UTC",
  }).format(new Date(`${date}T12:00:00Z`));
