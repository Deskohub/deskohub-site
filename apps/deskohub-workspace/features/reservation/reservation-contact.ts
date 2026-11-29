import { isPhoneNumber } from "@deskohub/phone-number";
import {
  makeNormalizedReservationContactSchema,
  makeReservationContactSchemas,
  reservationContactLimits,
} from "@deskohub/workspace-domain/features/reservation/reservation-contact";
import { Schema } from "effect";
import { m } from "@/features/i18n";

const contactSchemas = makeReservationContactSchemas({
  nameMinimum: m.contactValidationNameMinimum({
    min: reservationContactLimits.name.min,
  }),
  nameMaximum: m.contactValidationNameMaximum({
    max: reservationContactLimits.name.max,
  }),
  emailRequired: m.contactValidationEmailRequired(),
  emailMaximum: m.contactValidationEmailMaximum({
    max: reservationContactLimits.email.max,
  }),
  emailInvalid: m.contactValidationEmailInvalid(),
  phoneRequired: m.contactValidationPhoneRequired(),
  phoneMaximum: m.contactValidationPhoneMaximum({
    max: reservationContactLimits.phone.max,
  }),
});

export const reservationCustomerNameSchema = contactSchemas.name;
export const reservationCustomerEmailSchema = contactSchemas.email;

/**
 * The phone a customer types, reading a number without a country calling code
 * in `defaultPhoneRegion` (the visitor locale's, `defaultPhoneRegion(locale)`).
 * It keeps the text as entered, trimmed.
 */
export const reservationCustomerPhoneSchema = (defaultPhoneRegion: string) =>
  contactSchemas.phone.check(
    Schema.makeFilter(
      (phone: string) => isPhoneNumber(phone, defaultPhoneRegion),
      {
        message: m.contactValidationPhoneInvalid(),
      }
    )
  );

/** The contact a customer types, phone read in `defaultPhoneRegion`. */
export const reservationCustomerSchema = (defaultPhoneRegion: string) =>
  Schema.Struct({
    name: reservationCustomerNameSchema,
    email: reservationCustomerEmailSchema,
    phone: reservationCustomerPhoneSchema(defaultPhoneRegion),
  });

/**
 * The contact of a normalized reservation. It carries no locale, so its phone
 * is checked only for what holds in every region; whether a national number is
 * valid is decided where the customer's input enters, with the visitor
 * locale's region, and a provider parse reads it with the submission's locale.
 */
export const normalizedReservationCustomerSchema =
  makeNormalizedReservationContactSchema(contactSchemas);
