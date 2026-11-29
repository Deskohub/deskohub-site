import { Schema } from "effect";
import {
  coworkReservationQuoteItemSchema,
  meetingRoomReservationQuoteItemSchema,
  officeReservationQuoteItemSchema,
  tableReservationQuoteItemSchema,
} from "./reservation-quote-schema";

export const reservationQuoteItemSchema = Schema.Union([
  coworkReservationQuoteItemSchema,
  meetingRoomReservationQuoteItemSchema,
  officeReservationQuoteItemSchema,
  tableReservationQuoteItemSchema,
]);
