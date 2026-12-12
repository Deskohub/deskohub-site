import { Schema } from "effect";
import { locales } from "@/features/i18n";

const submitReservationInputSchema = Schema.Struct({
  locale: Schema.Literals(locales),
  payStateToken: Schema.NonEmptyString,
  legalConsent: Schema.optionalKey(Schema.Boolean),
  earlyPerformanceConsent: Schema.optionalKey(Schema.Boolean),
  savedCardId: Schema.optionalKey(
    Schema.NonEmptyString.check(Schema.isMaxLength(18))
  ),
  method: Schema.optionalKey(Schema.Literals(["card", "qr"])),
});

export const submitReservationSchema = Schema.toStandardSchemaV1(
  submitReservationInputSchema
);

export type SubmitReservationInput = typeof submitReservationInputSchema.Type;
