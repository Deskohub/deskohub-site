import { supportedLocales as locales } from "@deskohub/i18n/locale-registry";
import { Schema } from "effect";
import { legalEvidenceMapSchema } from "../legal-evidence";
import { reservationQuotePaymentSchema } from "../reservation-quote-schema";

const checkoutDetailsBaseSchema = Schema.Struct({
  locale: Schema.Literals(locales),
  legal: legalEvidenceMapSchema,
  payment: reservationQuotePaymentSchema,
});

export const makeCheckoutDetailsSchema = <
  Reservation extends Schema.Top,
  PaymentFields extends Schema.Struct.Fields,
>(input: {
  readonly reservation: Reservation;
  readonly paymentFields: PaymentFields;
}) =>
  Schema.Struct({
    ...checkoutDetailsBaseSchema.fields,
    reservation: input.reservation,
    payment: Schema.Struct({
      ...checkoutDetailsBaseSchema.fields.payment.fields,
      ...input.paymentFields,
    }),
  });
