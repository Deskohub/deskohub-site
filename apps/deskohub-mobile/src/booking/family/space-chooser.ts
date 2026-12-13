import type {
  CustomerAvailability,
  CustomerBookableCoworkTier,
  CustomerBookableDates,
  CustomerOffering,
  CustomerReservationFamily,
  Money,
} from "@deskohub/workspace-customer-api";
import { Option } from "effect";
import { coworkOfferings } from "../selection/cowork-selection";
import { meetingRoomOfferings } from "../selection/meeting-room-selection";
import { officeOfferingOf } from "./office-booking-model";

export type SpaceUnit =
  | { readonly kind: "day" }
  | { readonly kind: "day-one-seat" }
  | { readonly kind: "hour" }
  | { readonly kind: "length"; readonly label: string };

export type SpaceFacts =
  | { readonly kind: "catalog"; readonly text: string }
  | { readonly kind: "office-seats"; readonly maximum: number }
  | { readonly kind: "always-open" };

export interface SpaceCard {
  readonly id: string;
  readonly section: "cowork" | "rooms";
  readonly family: CustomerReservationFamily;
  readonly tier?: CustomerBookableCoworkTier;
  readonly name: string;
  readonly description?: string;
  readonly facts?: SpaceFacts;
  readonly offering: CustomerOffering;
  readonly unit: SpaceUnit;
  readonly dates: CustomerBookableDates;
}

const cheapest = <
  A extends { readonly advertisedPrice: { readonly price: Money } },
>(
  offerings: ReadonlyArray<A>
): A | undefined => {
  let result: A | undefined;
  for (const offering of offerings) {
    if (
      result === undefined ||
      offering.advertisedPrice.price.value *
        10 **
          (result.advertisedPrice.price.exponent -
            offering.advertisedPrice.price.exponent) <
        result.advertisedPrice.price.value
    ) {
      result = offering;
    }
  }
  return result;
};

const officeCard = (
  offerings: ReadonlyArray<CustomerOffering>
): SpaceCard | undefined => {
  const office = Option.getOrUndefined(officeOfferingOf(offerings));
  if (office === undefined) return undefined;
  return {
    id: "office",
    section: "rooms",
    family: "office",
    name: office.name,
    facts:
      office.maximumSeats !== undefined && office.maximumSeats > 1
        ? { kind: "office-seats", maximum: office.maximumSeats }
        : { kind: "always-open" },
    offering: office,
    unit: { kind: "day-one-seat" },
    dates: office.bookableDates,
  };
};

const meetingRoomCard = (
  offerings: ReadonlyArray<CustomerOffering>
): SpaceCard | undefined => {
  const lengths = meetingRoomOfferings(offerings);
  const hourly = lengths.find(({ duration }) => duration === "hour:1");
  const room = hourly ?? cheapest(lengths);
  if (room === undefined) return undefined;
  const capacity = room.facts.find(({ kind }) => kind === "capacity");
  return {
    id: "meeting-room",
    section: "rooms",
    family: "meeting-room",
    name: room.name,
    facts:
      capacity === undefined
        ? { kind: "always-open" }
        : { kind: "catalog", text: capacity.text },
    offering: room,
    unit:
      room.duration === "hour:1"
        ? { kind: "hour" }
        : { kind: "length", label: room.durationLabel },
    dates: room.bookableDates,
  };
};

const coworkCards = (offerings: ReadonlyArray<CustomerOffering>) =>
  coworkOfferings(offerings).map(
    (offering): SpaceCard => ({
      id: offering.tier,
      section: "cowork",
      family: "cowork",
      tier: offering.tier,
      name: offering.name,
      description: offering.description,
      offering,
      unit: { kind: "day" },
      dates: offering.bookableDates,
    })
  );

/** Bookable product cards, in the order shown under their two group headings. */
export const spaceCards = (
  offerings: ReadonlyArray<CustomerOffering>
): ReadonlyArray<SpaceCard> => {
  const coworkers = coworkCards(offerings);
  const rooms = [officeCard(offerings), meetingRoomCard(offerings)].filter(
    (card): card is SpaceCard => card !== undefined
  );
  return [...coworkers, ...rooms];
};

/** A route that carries the chosen date and, for cowork, the selected tier. */
export const spaceCardHref = (card: SpaceCard, date: string) => {
  const params = new URLSearchParams({ date });
  if (card.tier !== undefined) params.set("tier", card.tier);
  return `/book/${card.family}?${params.toString()}` as const;
};

/** Whether the selected date falls inside the product's advertised window. */
export const spaceCardIncludesDate = (card: SpaceCard, date: string) =>
  card.dates.earliest <= date && date <= card.dates.latest;

/** A cowork card is sold out only after a successful day read confirms it. */
export const spaceCardIsSoldOut = (
  card: SpaceCard,
  date: string,
  availability: CustomerAvailability | undefined
) =>
  card.tier !== undefined &&
  spaceCardIncludesDate(card, date) &&
  availability?.unavailableCoworkTiers.includes(card.tier) === true;
