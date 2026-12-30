import { Result, Schema } from "effect";
import { reservationBillingSelectionSchema } from "../accounting/reservation-billing-selection.i18n";
import {
  getReservationPeopleSeats,
  reservationPeopleSchema,
  validateReservationPeople,
} from "../reservation-invitees/reservation-people";
import { officeSeatsSchema } from "./office-reservation.i18n";
import { reservationCustomerSchema } from "./reservation-contact.i18n";

/**
 * The reservation page query parameter that carries the sealed contact
 * details a signed-out customer typed before verifying the email.
 */
export const checkoutContactQueryParam = "contact";

/**
 * What a signed-out customer types at the contact-details step, phone read in
 * `defaultPhoneRegion` (the visitor locale's, `defaultPhoneRegion(locale)`).
 * It rides on the sign-in's return path, so the reservation page the sign-in
 * lands on can save the profile and continue the checkout.
 */
export const reservationCheckoutContactSchema = (defaultPhoneRegion: string) =>
  Schema.Struct({
    ...reservationCustomerSchema(defaultPhoneRegion).fields,
    billing: reservationBillingSelectionSchema,
    marketingConsent: Schema.Boolean,
  });

export type ReservationCheckoutContact = ReturnType<
  typeof reservationCheckoutContactSchema
>["Type"];

/** The office selection that must survive the email check. */
export const checkoutPeopleSelectionSchema = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("people"),
    people: reservationPeopleSchema,
  }),
  Schema.Struct({ kind: Schema.Literal("seats"), seats: officeSeatsSchema }),
]);
export type CheckoutPeopleSelection = typeof checkoutPeopleSelectionSchema.Type;

const reservationPeopleEqual = Schema.toEquivalence(reservationPeopleSchema);

/** Whether a verified draft still names exactly the attendees of the held office. */
export const matchesHeldPeopleSelection = (
  held: CheckoutPeopleSelection,
  draft: CheckoutPeopleSelection,
  context: { readonly seats: number; readonly contactEmail?: string }
): boolean => {
  if (held.kind === "seats") {
    return (
      draft.kind === "seats" &&
      draft.seats === held.seats &&
      held.seats === context.seats
    );
  }
  if (draft.kind !== "people") return false;

  const checked = validateReservationPeople(draft.people, {
    seatCapacity: context.seats,
    contactEmail: context.contactEmail,
  });
  return (
    Result.isSuccess(checked) &&
    getReservationPeopleSeats(checked.success) === context.seats &&
    reservationPeopleEqual(held.people, checked.success)
  );
};
