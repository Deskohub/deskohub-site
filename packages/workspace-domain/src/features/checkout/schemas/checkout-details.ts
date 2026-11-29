import type { SupportedLocale as Locale } from "@deskohub/i18n/locale-registry";
import { Match, Schema } from "effect";
import type {
  NormalizedCoworkReservationOrder,
  NormalizedMeetingRoomReservationOrder,
  NormalizedOfficeReservationOrder,
  NormalizedTableReservationOrder,
} from "../../reservation/normalized-reservation-order";
import type { CoworkReservationQuote } from "../reservation-quote-cowork";
import type { MeetingRoomReservationQuote } from "../reservation-quote-meeting-room";
import type { OfficeReservationQuote } from "../reservation-quote-office";
import type { TableReservationQuote } from "../reservation-quote-table";
import {
  coworkCheckoutDetailsSchema,
  getCoworkCheckoutDetails,
} from "./checkout-details-cowork";
import {
  getMeetingRoomCheckoutDetails,
  meetingRoomCheckoutDetailsSchema,
} from "./checkout-details-meeting-room";
import {
  getOfficeCheckoutDetails,
  officeCheckoutDetailsSchema,
} from "./checkout-details-office";
import {
  getTableCheckoutDetails,
  tableCheckoutDetailsSchema,
} from "./checkout-details-table";

export const checkoutDetailsSchema = Schema.Union([
  coworkCheckoutDetailsSchema,
  meetingRoomCheckoutDetailsSchema,
  officeCheckoutDetailsSchema,
  tableCheckoutDetailsSchema,
]).annotate({
  identifier: "CheckoutDetails",
  description: "Transient PII-free checkout provider snapshot.",
});

export type CheckoutDetails = typeof checkoutDetailsSchema.Type;

/**
 * Checkout details for log annotations: the reservation kind and how many
 * discounts the price includes. The details themselves, with the reservation
 * projection, price summary and legal evidence, stay off every row the
 * annotation reaches.
 */
export const checkoutDetailsLogFields = (details: CheckoutDetails) => ({
  reservationKind: details.reservation.kind,
  discountCount: details.payment.discounts.length,
});

/** A submitted reservation of any family with its quote. */
type PricedReservation =
  | {
      readonly kind: NormalizedCoworkReservationOrder["kind"];
      readonly reservation: NormalizedCoworkReservationOrder;
      readonly quote: CoworkReservationQuote;
    }
  | {
      readonly kind: NormalizedMeetingRoomReservationOrder["kind"];
      readonly reservation: NormalizedMeetingRoomReservationOrder;
      readonly quote: MeetingRoomReservationQuote;
    }
  | {
      readonly kind: NormalizedOfficeReservationOrder["kind"];
      readonly reservation: NormalizedOfficeReservationOrder;
      readonly quote: OfficeReservationQuote;
    }
  | {
      readonly kind: "table";
      readonly reservation: NormalizedTableReservationOrder;
      readonly quote: TableReservationQuote;
    };

/** The checkout details of a priced reservation, by its family. */
export const getCheckoutDetails = (input: {
  readonly locale: Locale;
  readonly priced: PricedReservation;
  readonly legalEvidence: CheckoutDetails["legal"];
}): CheckoutDetails => {
  const { locale, legalEvidence } = input;
  return Match.value(input.priced).pipe(
    Match.discriminatorsExhaustive("kind")({
      cowork: ({ reservation, quote }) =>
        getCoworkCheckoutDetails({ locale, reservation, quote, legalEvidence }),
      "meeting-room": ({ reservation, quote }) =>
        getMeetingRoomCheckoutDetails({
          locale,
          reservation,
          quote,
          legalEvidence,
        }),
      office: ({ reservation, quote }) =>
        getOfficeCheckoutDetails({ locale, reservation, quote, legalEvidence }),
      table: ({ reservation, quote }) =>
        getTableCheckoutDetails({ locale, reservation, quote, legalEvidence }),
    })
  );
};
