import type { ReservationOrderData } from "@deskohub/workspace-domain/features/reservation/reservation-order";
import { Effect, Match } from "effect";
import { getCoworkReservationQuote } from "@/features/checkout/reservation-quote-cowork";
import { getReservationQuoteFingerprint } from "@/features/checkout/reservation-quote-fingerprint";
import { getMeetingRoomReservationQuote } from "@/features/checkout/reservation-quote-meeting-room";
import { getOfficeReservationQuote } from "@/features/checkout/reservation-quote-office";
import { getTableReservationQuote } from "@/features/checkout/reservation-quote-table";
import type { DiscountQuote } from "@/features/discounts/contracts";

export const buildReservationQuote = Effect.fn("buildReservationQuote")(
  function* (
    reservation: ReservationOrderData,
    options: {
      readonly discountQuote?: DiscountQuote;
    } = {}
  ) {
    const quoteWithoutFingerprint = yield* Match.value(reservation).pipe(
      Match.discriminatorsExhaustive("kind")({
        cowork: (coworkReservation) =>
          getCoworkReservationQuote(coworkReservation, {
            discountQuote: options.discountQuote,
          }),
        "meeting-room": (meetingRoomReservation) =>
          getMeetingRoomReservationQuote(meetingRoomReservation, {
            discountQuote: options.discountQuote,
          }),
        office: (officeReservation) =>
          getOfficeReservationQuote(officeReservation, {
            discountQuote: options.discountQuote,
          }),
        table: (tableReservation) =>
          getTableReservationQuote(tableReservation, options),
      })
    );
    const fingerprint = getReservationQuoteFingerprint(
      reservation,
      quoteWithoutFingerprint
    );

    return {
      ...quoteWithoutFingerprint,
      fingerprint,
    };
  }
);
