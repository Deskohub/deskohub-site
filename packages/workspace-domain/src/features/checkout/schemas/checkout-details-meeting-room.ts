import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import {
  getMeetingRoomReservationDetails,
  meetingRoomReservationDetailsSchema,
} from "../../reservation/meeting-room-reservation-pricing";
import type { NormalizedMeetingRoomReservationOrder } from "../../reservation/normalized-reservation-order";
import {
  type MeetingRoomReservationQuote,
  meetingRoomReservationQuoteItemSchema,
} from "../reservation-quote-meeting-room";
import { makeCheckoutDetailsSchema } from "./checkout-details-base";

export const meetingRoomCheckoutDetailsSchema = makeCheckoutDetailsSchema({
  reservation: meetingRoomReservationDetailsSchema,
  paymentFields: {
    items: Schema.Array(meetingRoomReservationQuoteItemSchema),
  },
});

export type MeetingRoomCheckoutDetails =
  typeof meetingRoomCheckoutDetailsSchema.Type;

export const getMeetingRoomCheckoutDetails = (input: {
  readonly locale: Locale;
  readonly reservation: NormalizedMeetingRoomReservationOrder;
  readonly quote: MeetingRoomReservationQuote;
  readonly legalEvidence: MeetingRoomCheckoutDetails["legal"];
}): MeetingRoomCheckoutDetails => ({
  locale: input.locale,
  reservation: getMeetingRoomReservationDetails(input.reservation),
  payment: {
    expectedPrice: input.quote.payment.expectedPrice,
    undiscountedPrice: input.quote.payment.undiscountedPrice,
    discounts: input.quote.payment.discounts,
    items: input.quote.items,
  },
  legal: input.legalEvidence,
});
