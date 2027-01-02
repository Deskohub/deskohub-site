import * as m from "@deskohub/i18n/paraglide/messages";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import type { AdvertisedPriceRequest } from "@deskohub/workspace-domain/features/checkout/advertised-price";
import type { CheckoutSummaryDiscount } from "@deskohub/workspace-domain/features/checkout/checkout-summary";
import { workspaceMeetingRoomCatalog } from "@deskohub/workspace-domain/features/checkout/meeting-room-product-catalog";
import {
  getCoworkTierCoffeeAddon,
  getCoworkTierWorkstationAddon,
  getWorkspaceMeetingRoomPriceForDuration,
  getWorkspaceOfficeAccessPrice,
  getWorkspaceOfficePrice,
  getWorkspaceOfficeSeatPrice,
  getWorkspaceProductByTier,
  getWorkspaceProductCoffeeLinePriceForTier,
  type WorkspaceCoworkCurrentTier,
  type WorkspaceProductMonitorOption,
  workspaceCoworkCurrentTiers,
  workspaceProductMonitorOptions,
  workspaceProductWorkstationAddonPrice,
} from "@deskohub/workspace-domain/features/checkout/product-catalog";
import {
  getWorkspaceMeetingRoomDurationLabel,
  getWorkspaceMeetingRoomProductTitle,
  getWorkspaceOfficeProductTitle,
  getWorkspaceProductMonitorTitle,
  getWorkspaceProductTierTitle,
  workspaceProductTierCardMessages,
  workspaceProductTierMessages,
} from "@deskohub/workspace-domain/features/checkout/product-catalog.i18n";
import {
  getReservationQuoteDiscount,
  getReservationQuoteDiscountLastDay,
  type ReservationQuotePayment,
} from "@deskohub/workspace-domain/features/checkout/reservation-quote-schema";
import { getCoworkAdvertisedPriceReservation } from "@deskohub/workspace-domain/features/reservation/cowork-reservation.i18n";
import { getMeetingRoomDurationAdvertisedPriceRequests } from "@deskohub/workspace-domain/features/reservation/meeting-room-advertised-price";
import {
  getMeetingRoomReservationDurationKey,
  type MeetingRoomReservationDuration,
} from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation-duration";
import { getOfficeAdvertisedPriceRequest } from "@deskohub/workspace-domain/features/reservation/office-advertised-price";
import {
  officeReservationMaximumDays,
  officeReservationMaximumDurationHours,
} from "@deskohub/workspace-domain/features/reservation/office-reservation.i18n";
import type { ReservationSelection } from "@deskohub/workspace-domain/features/reservation/selection-path";
import type { Money } from "@deskohub/workspace-domain/shared/money/money";
import { joinSentences } from "@deskohub/workspace-domain/shared/utils/sentences";
import {
  type WorkspaceOpeningHours,
  workspaceSiteConstants,
} from "@deskohub/workspace-domain/shared/utils/site-constants";
import { plainDateStringSchema } from "@deskohub/workspace-domain/shared/utils/temporal";
import { Match } from "effect";

/** An optional or included extra of a cowork offer. */
type PublicOfferingAddOn = {
  readonly id: "coffee" | "workstation";
  readonly name: string;
  /** The price per day; zero when included. */
  readonly price: Money;
  readonly included: boolean;
  /** The configurations the customer chooses between, which share one price. */
  readonly options?: ReadonlyArray<{
    readonly id: WorkspaceProductMonitorOption;
    readonly name: string;
  }>;
};

/** A key fact about a space: how many it holds, or what it is equipped with. */
type PublicOfferingFact = {
  readonly kind: "capacity" | "equipment";
  readonly text: string;
};

type PublicOfferingCopy = {
  readonly name: string;
  readonly description: string;
  /** When and how the product can be used. */
  readonly usage: string;
};

/** One bookable product at its regular catalog price. */
export type PublicCatalogOffering = PublicOfferingCopy &
  (
    | {
        readonly kind: "cowork";
        readonly tier: WorkspaceCoworkCurrentTier;
        /** The tier in one line, as the booking page's offer card says it. */
        readonly summary: string;
        /** Per Prague calendar day. */
        readonly price: Money;
        readonly addOns: ReadonlyArray<PublicOfferingAddOn>;
      }
    | {
        readonly kind: "meeting-room";
        readonly duration: MeetingRoomReservationDuration;
        readonly durationLabel: string;
        /** The room's key facts, worded as the room's page lists them. */
        readonly facts: ReadonlyArray<PublicOfferingFact>;
        /** Per booking of the duration. */
        readonly price: Money;
      }
    | {
        readonly kind: "office";
        /** Office access per day, before seats. */
        readonly price: Money;
        /** Per reserved seat per day. */
        readonly seatPrice: Money;
        /**
         * The least a customer can pay: one day with one seat. Show this as
         * the office's price, because nobody can book access without a seat.
         */
        readonly startingPrice: Money;
        /** Absent while the office capacity cannot be read. */
        readonly maximumSeats?: number;
        /** Elapsed hours one booking may span, measured between Prague midnights. */
        readonly maximumDurationHours: number;
      }
  );

/**
 * The selection an offering's reservation link names: the cowork tier or the
 * meeting-room duration. The start stays open, so the page opens on the
 * earliest one, and the customer's last reservation fills the add-ons.
 */
export const getPublicOfferingSelection = (
  offering: PublicCatalogOffering
): ReservationSelection =>
  Match.value(offering).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: ({ tier }): ReservationSelection => ({
        kind: "cowork",
        entryTier: tier,
      }),
      "meeting-room": ({ duration }): ReservationSelection => ({
        kind: "meeting-room",
        duration: getMeetingRoomReservationDurationKey(duration),
      }),
      office: (): ReservationSelection => ({ kind: "office" }),
    })
  );

/** A catalog offering with the request that prices its smallest booking. */
export type PublicOfferingListing = {
  readonly offering: PublicCatalogOffering;
  /**
   * One day of the cowork tier without paid add-ons, one booking of the
   * meeting-room duration, or one office day with one seat, all starting on
   * the listing date.
   */
  readonly advertisedPriceRequest: AdvertisedPriceRequest;
};

/** The anonymous price a reservation page advertises for a smallest booking. */
export type PublicOfferingAdvertisedPrice = {
  /** Includes any public sale running now. */
  readonly price: Money;
  /** The sale discount included in `price`; zero without one. */
  readonly discount: Money;
  /** The last Prague day the sale can be booked, while one with an end runs. */
  readonly saleLastDay?: string;
  /**
   * While a sale runs: its discounts in the order they apply, which together
   * make up `discount`.
   */
  readonly discounts?: ReadonlyArray<CheckoutSummaryDiscount>;
};

/** The advertised price a quote's payment gives its smallest booking. */
export const getPublicOfferingAdvertisedPrice = (
  payment: ReservationQuotePayment
): PublicOfferingAdvertisedPrice => {
  const discount = getReservationQuoteDiscount(payment);
  const saleLastDay =
    discount.value > 0
      ? getReservationQuoteDiscountLastDay(payment)
      : undefined;

  return {
    price: payment.expectedPrice,
    discount,
    ...(saleLastDay && { saleLastDay }),
    ...(payment.discounts.length > 0 && {
      discounts: payment.discounts.map((applied) => ({
        discount: applied.discount,
        amount: applied.amount,
      })),
    }),
  };
};

/** One bookable product at its regular and its advertised price. */
export type PublicOffering = PublicCatalogOffering & {
  readonly advertisedPrice: PublicOfferingAdvertisedPrice;
};

/**
 * One bookable product on a page that renders without its quote: the
 * advertised price is absent when it could not be quoted.
 */
export type PublicPriceListOffering = PublicCatalogOffering &
  Partial<Pick<PublicOffering, "advertisedPrice">>;

/** The office offer, when office reservations are open. */
export type PublicOfficeOffer = {
  readonly maximumSeats?: number;
};

/** Every product customers can book anonymously, in catalog order. */
export const getPublicCatalogOfferings = ({
  locale,
  office,
}: {
  readonly locale: Locale;
  readonly office?: PublicOfficeOffer;
}): ReadonlyArray<PublicCatalogOffering> => [
  ...workspaceCoworkCurrentTiers.map((tier) => getCoworkOffering(tier, locale)),
  ...workspaceMeetingRoomCatalog.map(({ duration }) =>
    getMeetingRoomOffering(duration, locale)
  ),
  ...(office ? [getOfficeOffering(office, locale)] : []),
];

/**
 * Every product customers can book anonymously, in catalog order, with the
 * request that prices its smallest booking on `date`.
 */
export const getPublicOfferingListings = ({
  date,
  locale,
  office,
}: {
  /** The Prague date the advertised prices are for. */
  readonly date: Temporal.PlainDate;
  readonly locale: Locale;
  readonly office?: PublicOfficeOffer;
}): ReadonlyArray<PublicOfferingListing> => [
  ...workspaceCoworkCurrentTiers.map(
    (tier): PublicOfferingListing => ({
      offering: getCoworkOffering(tier, locale),
      advertisedPriceRequest: {
        locale,
        reservation: getCoworkAdvertisedPriceReservation({
          entryTier: tier,
          coffee: getCoworkTierCoffeeAddon(tier) === "included",
          date: date.toString(),
        }),
      },
    })
  ),
  ...getMeetingRoomDurationAdvertisedPriceRequests({
    locale,
    startDateTime: date.toPlainDateTime().toString({ smallestUnit: "minute" }),
  }).map(
    (advertisedPriceRequest): PublicOfferingListing => ({
      offering: getMeetingRoomOffering(
        advertisedPriceRequest.reservation.details.duration,
        locale
      ),
      advertisedPriceRequest,
    })
  ),
  ...(office
    ? [
        {
          offering: getOfficeOffering(office, locale),
          advertisedPriceRequest: getOfficeAdvertisedPriceRequest({
            locale,
            startsOn: plainDateStringSchema.make(date.toString()),
            endsOn: plainDateStringSchema.make(date.toString()),
            seats: 1,
          }),
        },
      ]
    : []),
];

/** The opening hours shown with the offerings. */
export const getPublicOpeningHours = (
  locale: Locale,
  { alwaysOpen }: WorkspaceOpeningHours = workspaceSiteConstants.openingHours
) => joinSentences(alwaysOpen && m.publicOfferingAlwaysOpen({}, { locale }));

const getCoworkOffering = (
  tier: WorkspaceCoworkCurrentTier,
  locale: Locale
): PublicCatalogOffering => {
  const coffeeAddon = getCoworkTierCoffeeAddon(tier);

  return {
    kind: "cowork",
    tier,
    name: getWorkspaceProductTierTitle(tier, locale),
    description: workspaceProductTierMessages[tier].description({}, { locale }),
    summary: workspaceProductTierCardMessages[tier].description({}, { locale }),
    usage: {
      "open-space": () => m.publicOfferingOpenSpaceUsage({}, { locale }),
      "reserved-desk": () =>
        joinSentences(
          m.publicOfferingReservedDeskUsage({}, { locale }),
          workspaceSiteConstants.openingHours.alwaysOpen &&
            m.publicOfferingReservedDeskAlwaysOpenAccess({}, { locale })
        ),
    }[tier](),
    price: getWorkspaceProductByTier(tier).price,
    addOns: [
      ...(coffeeAddon === "unavailable"
        ? []
        : [
            {
              id: "coffee" as const,
              name: m.reservationCoffeeLabel({}, { locale }),
              price: getWorkspaceProductCoffeeLinePriceForTier(tier),
              included: coffeeAddon === "included",
            },
          ]),
      ...(getCoworkTierWorkstationAddon(tier) === "unavailable"
        ? []
        : [
            {
              id: "workstation" as const,
              name: m.reservationWorkstationLabel({}, { locale }),
              price: workspaceProductWorkstationAddonPrice,
              included: false,
              options: workspaceProductMonitorOptions.map((option) => ({
                id: option,
                name: getWorkspaceProductMonitorTitle(option, locale),
              })),
            },
          ]),
    ],
  };
};

const getMeetingRoomOffering = (
  duration: MeetingRoomReservationDuration,
  locale: Locale
): PublicCatalogOffering => ({
  kind: "meeting-room",
  duration,
  durationLabel: getWorkspaceMeetingRoomDurationLabel(duration, locale),
  name: getWorkspaceMeetingRoomProductTitle(locale),
  description: m.reservationTierMeetingRoomDescription({}, { locale }),
  usage: m.publicOfferingMeetingRoomUsage({}, { locale }),
  facts: [
    { kind: "capacity", text: m.meetingRoomFactCapacity({}, { locale }) },
  ],
  price: getWorkspaceMeetingRoomPriceForDuration(duration),
});

const getOfficeOffering = (
  { maximumSeats }: PublicOfficeOffer,
  locale: Locale
): PublicCatalogOffering => ({
  kind: "office",
  name: getWorkspaceOfficeProductTitle(locale),
  description: m.publicOfferingOfficeDescription({}, { locale }),
  usage: m.publicOfferingOfficeUsage(
    {
      days: officeReservationMaximumDays.usual,
      clockChangeDays: officeReservationMaximumDays.whenClocksGoBack,
    },
    { locale }
  ),
  price: getWorkspaceOfficeAccessPrice(1),
  seatPrice: getWorkspaceOfficeSeatPrice(1),
  startingPrice: getWorkspaceOfficePrice({ seats: 1, dayCount: 1 }),
  ...(maximumSeats !== undefined && { maximumSeats }),
  maximumDurationHours: officeReservationMaximumDurationHours,
});
