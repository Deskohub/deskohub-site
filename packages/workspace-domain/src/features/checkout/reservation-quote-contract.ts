import { Schema } from "effect";
import { reservationQuoteItemSchema } from "./reservation-quote-item";
import { makeReservationQuoteSchema } from "./reservation-quote-schema";

const reservationQuoteSchema = makeReservationQuoteSchema(
  Schema.Array(reservationQuoteItemSchema)
).annotate({
  identifier: "ReservationQuote",
  description: "Authoritative reservation quote snapshot.",
});

export type ReservationQuote = typeof reservationQuoteSchema.Type;
