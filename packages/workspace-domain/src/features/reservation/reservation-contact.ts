import { Schema } from "effect";
import isEmail from "validator/lib/isEmail.js";

export const reservationContactLimits = {
  name: { min: 2, max: 100 },
  email: { max: 255 },
  phone: { max: 20 },
} as const;

type ContactValidationMessages = {
  readonly nameMinimum: string;
  readonly nameMaximum: string;
  readonly emailRequired: string;
  readonly emailMaximum: string;
  readonly emailInvalid: string;
  readonly phoneRequired: string;
  readonly phoneMaximum: string;
};

export const makeReservationContactSchemas = (
  messages?: ContactValidationMessages
) => ({
  name: Schema.Trim.check(
    Schema.isMinLength(reservationContactLimits.name.min, {
      message: messages?.nameMinimum,
    }),
    Schema.isMaxLength(reservationContactLimits.name.max, {
      message: messages?.nameMaximum,
    })
  ),
  email: Schema.Trim.check(
    Schema.isNonEmpty({ message: messages?.emailRequired }),
    Schema.isMaxLength(reservationContactLimits.email.max, {
      message: messages?.emailMaximum,
    }),
    Schema.makeFilter((email) => isEmail(email), {
      message: messages?.emailInvalid,
    })
  ),
  phone: Schema.Trim.check(
    Schema.isNonEmpty({ message: messages?.phoneRequired }),
    Schema.isMaxLength(reservationContactLimits.phone.max, {
      message: messages?.phoneMaximum,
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
