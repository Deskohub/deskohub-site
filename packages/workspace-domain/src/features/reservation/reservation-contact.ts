import { Schema } from "effect";
import isEmail from "validator/lib/isEmail.js";

export const reservationContactLimits = {
  name: { min: 2, max: 100 },
  email: { max: 255 },
  phone: { max: 20 },
} as const;

/**
 * Why a contact field was rejected. Callers without a locale read these codes
 * as the issue messages; the app replaces them with localized text.
 */
export const reservationContactValidationCodes = {
  nameMinimum: "contact_name_minimum",
  nameMaximum: "contact_name_maximum",
  emailRequired: "contact_email_required",
  emailMaximum: "contact_email_maximum",
  emailInvalid: "contact_email_invalid",
  phoneRequired: "contact_phone_required",
  phoneMaximum: "contact_phone_maximum",
  phoneInvalid: "contact_phone_invalid",
} as const;

export type ReservationContactValidationCode =
  (typeof reservationContactValidationCodes)[keyof typeof reservationContactValidationCodes];

export type ContactValidationMessages = {
  readonly nameMinimum: string;
  readonly nameMaximum: string;
  readonly emailRequired: string;
  readonly emailMaximum: string;
  readonly emailInvalid: string;
  readonly phoneRequired: string;
  readonly phoneMaximum: string;
};

export const makeReservationContactSchemas = (
  messages: ContactValidationMessages = reservationContactValidationCodes
) => ({
  name: Schema.Trim.check(
    Schema.isMinLength(reservationContactLimits.name.min, {
      message: messages.nameMinimum,
    }),
    Schema.isMaxLength(reservationContactLimits.name.max, {
      message: messages.nameMaximum,
    })
  ),
  email: Schema.Trim.check(
    Schema.isNonEmpty({ message: messages.emailRequired }),
    Schema.isMaxLength(reservationContactLimits.email.max, {
      message: messages.emailMaximum,
    }),
    Schema.makeFilter((email) => isEmail(email), {
      message: messages.emailInvalid,
    })
  ),
  phone: Schema.Trim.check(
    Schema.isNonEmpty({ message: messages.phoneRequired }),
    Schema.isMaxLength(reservationContactLimits.phone.max, {
      message: messages.phoneMaximum,
    })
  ),
});

export const makeNormalizedReservationContactSchema = ({
  name,
  email,
  phone,
}: ReturnType<typeof makeReservationContactSchemas>) =>
  Schema.Struct({
    name: Schema.toType(name),
    email: Schema.toType(email),
    phone: Schema.toType(phone),
  });

const reservationContactSchemas = makeReservationContactSchemas();

/** A contact name, trimmed; issues carry {@link reservationContactValidationCodes}. */
export const reservationContactNameSchema = reservationContactSchemas.name;

/** A contact email, trimmed; issues carry {@link reservationContactValidationCodes}. */
export const reservationContactEmailSchema = reservationContactSchemas.email;

/** The locale-free contact of a normalized reservation. */
export const normalizedReservationContactSchema =
  makeNormalizedReservationContactSchema(reservationContactSchemas);
