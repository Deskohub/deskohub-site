import type {
  CustomerPassCatalog,
  CustomerPassTier,
} from "@deskohub/workspace-customer-api";
import Lock from "lucide-react-native/icons/lock";
import { tierArtwork } from "../../../booking/family/cowork-tier-cards";
import type { CoworkDayHours } from "../../../booking/selection/cowork-selection";
import { BookingSectionHeading } from "../../../booking/ui/booking-section-heading";
import { formatPragueTime } from "../../../booking/ui/prague-date-format";
import type { AppLocale } from "../../../i18n/app-locale";
import { m } from "../../../i18n/messages";
import { formatMoney } from "../../../i18n/money-format";
import { Disclosure } from "../../../ui/disclosure";
import { Text } from "../../../ui/text";
import { space } from "../../../ui/tokens";
import { useViewport, wideGutter } from "../../../ui/viewport";
import {
  entryPackOffer,
  entryPackSizes,
  entryPricePerDay,
  type PassPurchaseSelection,
} from "../pass-purchase-selection";
import { ChooseCards, ChooseNote } from "./choose-cards";
import type { OpenSpaceDay, PassOptionProps } from "./pass-choose";

const seats: readonly CustomerPassTier[] = [
  "open-space",
  "reserved-desk",
  "reserved-desk-workstation",
];

const seatNames = {
  "open-space": m.pass_choose_open_space,
  "reserved-desk": m.pass_choose_reserved_desk,
  "reserved-desk-workstation": m.pass_choose_entry_workstation,
} satisfies Record<CustomerPassTier, unknown>;

/** The seat's name as the entry pack's choice and summary show it. */
export const entryPackSeatName = (tier: CustomerPassTier, locale: AppLocale) =>
  seatNames[tier]({}, { locale });

const seatSummary = (
  tier: CustomerPassTier,
  dayHours: CoworkDayHours | undefined,
  locale: AppLocale
) => {
  switch (tier) {
    case "open-space":
      return dayHours?.endsAt === undefined
        ? m.pass_choose_entry_open_space_summary({}, { locale })
        : m.pass_choose_entry_open_space_summary_until(
            { until: formatPragueTime(dayHours.endsAt, locale) },
            { locale }
          );
    case "reserved-desk":
      return m.pass_choose_entry_reserved_desk_summary({}, { locale });
    case "reserved-desk-workstation":
      return m.pass_choose_entry_workstation_summary({}, { locale });
  }
};

/** What coffee costs on a day booked with the pack, once the price is known. */
const seatCoffee = (
  tier: CustomerPassTier,
  openSpacePrice: OpenSpaceDay["openSpaceCoffeePrice"],
  locale: AppLocale
) => {
  if (tier !== "open-space")
    return m.pass_choose_entry_coffee_included({}, { locale });
  return (
    openSpacePrice &&
    m.pass_choose_entry_coffee(
      { price: formatMoney(openSpacePrice, locale) },
      { locale }
    )
  );
};

/**
 * The patch for choosing a pack size: the seat stays when it comes in that
 * size, otherwise the first seat that does takes its place.
 */
export const entryPackSizeChange = (
  catalog: CustomerPassCatalog,
  tier: CustomerPassTier,
  size: PassPurchaseSelection["size"]
): Partial<PassPurchaseSelection> => {
  if (entryPackOffer(catalog, { tier, size })) return { size };
  const seat = seats.find((next) =>
    entryPackOffer(catalog, { tier: next, size })
  );
  return seat === undefined ? { size } : { size, tier: seat };
};

// A size card needs this much width, in dp at 100% text, to keep its label
// and radio on one line; narrower, the cards stack.
const sizeCardMinWidth = 140;

/**
 * The entry pack's choice: the pack size first, then the seat with the
 * chosen size's rate per day, and the Open Space rules folded under them.
 */
export function EntryPackChoices({
  catalog,
  selection,
  onChange,
  locale,
  openSpaceDayHours,
  openSpaceCoffeePrice,
}: PassOptionProps & OpenSpaceDay) {
  const { availableWidth, fontScale, isWide } = useViewport();
  const { tier, size } = selection;
  const sizes = entryPackSizes(catalog);
  if (sizes.length === 0) return null;

  const gutter = isWide ? wideGutter : space.gutter;
  const sizeCardWidth =
    (availableWidth - 2 * gutter - space.sm * (sizes.length - 1)) /
    sizes.length;
  const sizeLabel = m.pass_choose_pack_heading({}, { locale });
  const sizeOptions = sizes.map((packSize) => {
    const offer =
      entryPackOffer(catalog, { tier, size: packSize }) ??
      catalog.entryPacks.find(({ product }) => product.size === packSize);
    return {
      value: packSize,
      label: m.pass_choose_entries({ count: packSize }, { locale }),
      content: offer && (
        <Text variant="bodySmall" tone="muted">
          {m.pass_choose_validity_months(
            { count: offer.validityMonths },
            { locale }
          )}
        </Text>
      ),
    };
  });

  const seatLabel = m.booking_cowork_tier_heading({}, { locale });
  const seatOptions = seats.flatMap((seat) => {
    if (!catalog.entryPacks.some(({ product }) => product.tier === seat))
      return [];
    const offer = entryPackOffer(catalog, { tier: seat, size });
    const coffee = seatCoffee(seat, openSpaceCoffeePrice, locale);
    return [
      {
        value: seat,
        label: entryPackSeatName(seat, locale),
        disabled: offer === undefined,
        thumbnail: tierArtwork(
          seat === "open-space" ? "open-space" : "reserved-desk",
          seat === "reserved-desk-workstation"
        ),
        content: (
          <>
            <Text variant="bodySmall" tone="muted">
              {seatSummary(seat, openSpaceDayHours, locale)}
            </Text>
            {offer && (
              <Text variant="subhead" tone="positive" numeric>
                {m.pass_choose_per_day(
                  { price: formatMoney(entryPricePerDay(offer), locale) },
                  { locale }
                )}
              </Text>
            )}
            {coffee && (
              <Text variant="bodySmall" tone="muted">
                {coffee}
              </Text>
            )}
          </>
        ),
      },
    ];
  });

  return (
    <>
      <BookingSectionHeading title={sizeLabel} first />
      <ChooseCards
        label={sizeLabel}
        options={sizeOptions}
        selected={size}
        direction={
          sizeCardWidth / fontScale >= sizeCardMinWidth ? "row" : "column"
        }
        onSelect={(next) => onChange(entryPackSizeChange(catalog, tier, next))}
      />
      <ChooseNote icon={Lock}>
        {m.booking_pass_final_dates({}, { locale })}
      </ChooseNote>
      <BookingSectionHeading title={seatLabel} />
      <ChooseCards
        label={seatLabel}
        options={seatOptions}
        selected={tier}
        onSelect={(next) => onChange({ tier: next })}
      />
      {tier === "open-space" && (
        <Disclosure
          label={m.pass_choose_open_space_rules_toggle({}, { locale })}
        >
          {m.pass_choose_open_space_rules({}, { locale })}
        </Disclosure>
      )}
    </>
  );
}
