/**
 * Whether the reservation is finished: its access details reached the customer
 * once, at `fulfilledAt`. That date is the invoice's fulfilment date and
 * never moves. Moving a finished booking sends new access details, and
 * `fulfillmentState` then follows that send while the booking stays finished
 * (`getAccessUpdate`). A bounce of the first delivery clears the date.
 */
export const isFulfilledReservation = <
  Reservation extends { readonly fulfilledAt: Temporal.Instant | null },
>(
  reservation: Reservation
): reservation is Reservation & { readonly fulfilledAt: Temporal.Instant } =>
  reservation.fulfilledAt !== null;
