import { Effect } from "effect";
import { getWorkspaceMeetingRoomPriceForDuration } from "@/features/checkout/product-catalog";
import type { ReservationQuoteError } from "@/features/checkout/reservation-quote-error";
import type { DiscountQuote } from "@/features/discounts/contracts";
import type { MeetingRoomReservationPricingInput } from "@/features/reservation/meeting-room-reservation";

export {
  type MeetingRoomReservationQuote,
  meetingRoomReservationQuoteItemSchema,
  meetingRoomReservationQuoteSchema,
} from "@deskohub/workspace-domain/features/checkout/reservation-quote-schema";

import type { MeetingRoomReservationQuote } from "@deskohub/workspace-domain/features/checkout/reservation-quote-schema";

type MeetingRoomReservationQuoteItem = MeetingRoomReservationQuote["items"][0];

export type CanonicalMeetingRoomReservation = {
  readonly kind: "meeting-room";
  readonly duration: MeetingRoomReservationPricingInput["duration"];
  readonly reservationDate: MeetingRoomReservationPricingInput["reservationDate"];
};

export const getMeetingRoomReservationQuote = (
  reservation: Pick<MeetingRoomReservationPricingInput, "duration">,
  options: {
    readonly discountQuote?: DiscountQuote;
  } = {}
): Effect.Effect<
  {
    readonly items: readonly [MeetingRoomReservationQuoteItem];
    readonly payment: {
      readonly expectedPrice: MeetingRoomReservationQuoteItem["amount"];
      readonly undiscountedPrice: MeetingRoomReservationQuoteItem["amount"];
      readonly discounts: DiscountQuote["discounts"];
    };
  },
  ReservationQuoteError
> => {
  const amount = getWorkspaceMeetingRoomPriceForDuration(reservation.duration);
  const discounts = options.discountQuote?.discounts ?? [];
  const expectedPrice = options.discountQuote?.discountedSubtotal ?? amount;

  return Effect.succeed({
    items: [
      {
        type: "meeting-room",
        duration: reservation.duration,
        amount,
      },
    ],
    payment: {
      expectedPrice,
      undiscountedPrice: amount,
      discounts,
    },
  });
};

export const getCanonicalMeetingRoomReservation = (
  reservation: Pick<
    MeetingRoomReservationPricingInput,
    "duration" | "reservationDate"
  >
): CanonicalMeetingRoomReservation => ({
  kind: "meeting-room" as const,
  duration: reservation.duration,
  reservationDate: reservation.reservationDate,
});
