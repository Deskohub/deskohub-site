import * as m from "@deskohub/i18n/paraglide/messages";
import type { Locale } from "@deskohub/i18n/paraglide/runtime";
import { AgentToolError } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-error";
import { toAgentToolMoney } from "@deskohub/workspace-domain/features/agent-tools/agent-tool-money";
import {
  type AgentOffering,
  type ListOfferingsResult,
  listOfferingsResultSchema,
} from "@deskohub/workspace-domain/features/agent-tools/list-offerings.schema";
import {
  getPublicOfferingSelection,
  getPublicOpeningHours,
  type PublicOffering,
} from "@deskohub/workspace-domain/features/checkout/public-offerings";
import { getTableBaseAmount } from "@deskohub/workspace-domain/features/checkout/table-product-catalog";
import { entryPackTerms } from "@deskohub/workspace-domain/features/passes/entry-pack-terms";
import { getMeetingRoomReservationDurationKey } from "@deskohub/workspace-domain/features/reservation/meeting-room-reservation-duration";
import { workspaceSiteConstants } from "@deskohub/workspace-domain/shared/utils/site-constants";
import { discoveryTools } from "@deskohub/workspace-ports";
import { Effect, Match, Schema } from "effect";
import { loadPublicOfferings } from "../checkout/backend/checkout/public-offerings";
import { CoworkPassesReleaseGate } from "../passes/backend/cowork-passes-release-gate";
import { getShareableReservationUrl } from "../reservation/backend/shareable-reservation-url";
import { loadTeamTableOfferings } from "../team-table/backend/team-table-offerings";
import {
  agentToolLocaleField,
  defineAgentTool,
  getAgentToolLocale,
} from "./agent-tool";

export const listOfferingsTool = defineAgentTool({
  name: discoveryTools.offerings,
  title: "List Deskohub Workspace offerings",
  description:
    "Lists every product Deskohub Workspace in Prague offers, with its regular price and today's price including any public sale, in CZK, plus add-ons, usage limits, opening hours, and the reservation page for each. Use get_quote for the exact price of another date or selection.",
  access: "public",
  readOnly: true,
  unavailableCode: "offerings_unavailable",
  input: Schema.Struct({ locale: agentToolLocaleField }),
  output: listOfferingsResultSchema,
  run: Effect.fn("agentTools.listOfferings")((input) =>
    Effect.Do.pipe(
      Effect.let("locale", () => getAgentToolLocale(input)),
      Effect.bind("listing", ({ locale }) => loadAgentOfferings(locale)),
      Effect.bind("packsOnSale", () => CoworkPassesReleaseGate.isOpen),
      Effect.map(
        ({ locale, listing, packsOnSale }): ListOfferingsResult => ({
          business: getBusiness(locale),
          ...listing,
          ...(packsOnSale && { entry_pack_terms: entryPackTerms }),
        })
      )
    )
  ),
});

/**
 * Every offering with its prices for today, in `locale`: the listing
 * `list_offerings` and the booking view share.
 */
export const loadAgentOfferings = Effect.fn("agentTools.loadOfferings")(
  (locale: Locale) =>
    loadPublicOfferings(locale).pipe(
      Effect.flatMap(({ advertisedOn, offerings: publicOfferings }) =>
        Effect.all(
          {
            otherOfferings: Effect.forEach(publicOfferings, toAgentOffering, {
              concurrency: "unbounded",
            }),
            tableOfferings: loadAgentTeamTableOfferings({
              advertisedOn,
              locale,
            }),
          },
          { concurrency: "unbounded" }
        ).pipe(
          Effect.map(
            ({
              otherOfferings,
              tableOfferings,
            }): Omit<ListOfferingsResult, "business"> => ({
              advertised_on: advertisedOn.toString(),
              offerings: [...otherOfferings, ...tableOfferings],
            })
          )
        )
      ),
      Effect.mapError(AgentToolError.unavailable("offerings_unavailable"))
    )
);

const getBusiness = (locale: Locale): ListOfferingsResult["business"] => {
  const { address } = workspaceSiteConstants.location;

  return {
    name: workspaceSiteConstants.brand.name,
    address: `${address.street}, ${address.postalCode} ${address.city}`,
    opening_hours: getPublicOpeningHours(locale),
    booking: m.agentToolBookingHandoff({}, { locale }),
  };
};

const toAgentOffering = (offering: PublicOffering) =>
  getShareableReservationUrl(getPublicOfferingSelection(offering)).pipe(
    Effect.map((reservationUrl) =>
      Match.value(offering).pipe(
        Match.discriminatorsExhaustive("kind")({
          cowork: (cowork): AgentOffering => ({
            family: "cowork",
            tier: cowork.tier,
            ...getOfferingCopy(cowork),
            price: toAgentToolMoney(cowork.price),
            price_unit: "day",
            ...getAdvertisedPrice(cowork),
            add_ons: cowork.addOns.map((addOn) => ({
              id: addOn.id,
              name: addOn.name,
              price: toAgentToolMoney(addOn.price),
              price_unit: "day",
              included: addOn.included,
              ...(addOn.options && { options: addOn.options }),
            })),
            reservation_url: reservationUrl,
          }),
          "meeting-room": (meetingRoom): AgentOffering => ({
            family: "meeting-room",
            duration: getMeetingRoomReservationDurationKey(
              meetingRoom.duration
            ),
            duration_label: meetingRoom.durationLabel,
            ...getOfferingCopy(meetingRoom),
            price: toAgentToolMoney(meetingRoom.price),
            price_unit: "booking",
            ...getAdvertisedPrice(meetingRoom),
            add_ons: [],
            reservation_url: reservationUrl,
          }),
          office: (office): AgentOffering => ({
            family: "office",
            ...getOfferingCopy(office),
            price: toAgentToolMoney(office.price),
            price_unit: "day",
            ...getAdvertisedPrice(office),
            seat_price: toAgentToolMoney(office.seatPrice),
            starting_price: toAgentToolMoney(office.startingPrice),
            ...(office.maximumSeats !== undefined && {
              max_seats: office.maximumSeats,
            }),
            max_duration_hours: office.maximumDurationHours,
            add_ons: [],
            reservation_url: reservationUrl,
          }),
        })
      )
    )
  );

const loadAgentTeamTableOfferings = ({
  advertisedOn,
  locale,
}: {
  readonly advertisedOn: Temporal.PlainDate;
  readonly locale: Locale;
}) =>
  loadTeamTableOfferings({ advertisedOn, locale }).pipe(
    Effect.flatMap((rows) =>
      Effect.forEach(
        rows,
        ({ product, name, price, advertisedPrice, followingHourPrice }) =>
          getShareableReservationUrl({
            kind: product.kind,
            seats: product.seats,
          }).pipe(
            Effect.map(
              (reservationUrl): AgentOffering => ({
                family: product.kind,
                seats: product.seats,
                duration_minutes: product.durationMinutes,
                name,
                description: m.agentToolTeamTableDescription({}, { locale }),
                usage: m.agentToolTeamTableUsage({}, { locale }),
                price: toAgentToolMoney(price),
                price_unit: "booking",
                ...getAdvertisedPrice({ advertisedPrice }),
                seat_price: toAgentToolMoney(getTableBaseAmount(1)),
                following_hour_price: toAgentToolMoney(followingHourPrice),
                add_ons: [],
                reservation_url: reservationUrl,
              })
            )
          ),
        { concurrency: "unbounded" }
      )
    ),
    Effect.tapError(() =>
      Effect.logWarning("Team Table offerings unavailable for customer agents")
    ),
    Effect.orElseSucceed(() => [])
  );

const getOfferingCopy = ({
  name,
  description,
  usage,
}: Pick<PublicOffering, "name" | "description" | "usage">) => ({
  name,
  description,
  usage,
});

const getAdvertisedPrice = ({
  advertisedPrice,
}: Pick<PublicOffering, "advertisedPrice">) => ({
  advertised_price: toAgentToolMoney(advertisedPrice.price),
  discount: toAgentToolMoney(advertisedPrice.discount),
});
