import { Schema } from "effect";
import {
  workspaceCoworkCurrentTiers,
  workspaceProductMonitorOptions,
} from "../checkout/product-catalog";
import { meetingRoomReservationDurationKeySchema } from "../reservation/meeting-room-reservation-duration";
import { workspaceReservationKindSchema } from "../reservation/reservation-kind";
import { agentToolMoneySchema } from "./agent-tool-money";

export const agentOfferingSchema = Schema.Struct({
  family: workspaceReservationKindSchema,
  tier: Schema.optionalKey(Schema.Literals(workspaceCoworkCurrentTiers)),
  duration: Schema.optionalKey(meetingRoomReservationDurationKeySchema),
  duration_label: Schema.optionalKey(Schema.String),
  seats: Schema.optionalKey(
    Schema.Int.annotate({
      description:
        "Team Table only: the seats of the table this offering prices when full. A group of any size from 2 people up to the largest listed table can book.",
    })
  ),
  duration_minutes: Schema.optionalKey(
    Schema.Int.annotate({
      description: "Duration used to price a Team Table offering.",
    })
  ),
  name: Schema.String,
  description: Schema.String,
  usage: Schema.String,
  price: agentToolMoneySchema.annotate({
    description: "Regular price per price_unit.",
  }),
  price_unit: Schema.Literals(["day", "booking"]),
  advertised_price: agentToolMoneySchema.annotate({
    description:
      "Price on advertised_on including any public sale: a cowork day, a meeting-room booking of the listed duration, an office day with one seat, or a Team Table booking of the listed duration for as many people as the table seats.",
  }),
  discount: agentToolMoneySchema.annotate({
    description:
      "Public sale discount included in advertised_price; zero without one.",
  }),
  following_hour_price: Schema.optionalKey(
    agentToolMoneySchema.annotate({
      description:
        "Team Table only: additional hourly charge. Zero when the price is fixed per booking.",
    })
  ),
  seat_price: Schema.optionalKey(
    agentToolMoneySchema.annotate({
      description:
        "Regular price of one seat: per person for the whole booking for a Team Table, per seat and day for an office.",
    })
  ),
  starting_price: Schema.optionalKey(
    agentToolMoneySchema.annotate({
      description:
        "Office only: the regular price of the smallest booking, one day with one seat. Quote this as the starting price, because price leaves out the seat every booking needs.",
    })
  ),
  max_seats: Schema.optionalKey(Schema.Int),
  max_duration_hours: Schema.optionalKey(Schema.Int),
  add_ons: Schema.Array(
    Schema.Struct({
      id: Schema.Literals(["coffee", "workstation"]),
      name: Schema.String,
      price: agentToolMoneySchema,
      price_unit: Schema.Literal("day"),
      included: Schema.Boolean,
      options: Schema.optionalKey(
        Schema.Array(
          Schema.Struct({
            id: Schema.Literals(workspaceProductMonitorOptions),
            name: Schema.String,
          })
        )
      ),
    })
  ),
  reservation_url: Schema.String,
});

export type AgentOffering = typeof agentOfferingSchema.Type;

export const listOfferingsResultSchema = Schema.Struct({
  business: Schema.Struct({
    name: Schema.String,
    address: Schema.String,
    opening_hours: Schema.String,
    booking: Schema.String,
  }),
  advertised_on: Schema.String.annotate({
    description: "Prague date (YYYY-MM-DD) the advertised prices are for.",
  }),
  offerings: Schema.Array(agentOfferingSchema),
  entry_pack_terms: Schema.optionalKey(
    Schema.String.annotate({
      description:
        "While Entry packs are on sale: their validity, the coffee price and the booking rule, in English. Tell the customer before they buy a pack.",
    })
  ),
});

export type ListOfferingsResult = typeof listOfferingsResultSchema.Type;
