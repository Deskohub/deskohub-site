import { Schema } from "effect";
import { locales } from "@/features/i18n";

const submitReservationInputSchema = Schema.Struct({
  locale: Schema.Literals(locales),
  payStateToken: Schema.NonEmptyString,
  legalConsent: Schema.optionalKey(Schema.Boolean),
  /** The document versions Pay showed. A page opened before it sent them sends none. */
  acceptedDocuments: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({ key: Schema.String, hash: Schema.String })
    ).check(Schema.isMaxLength(2))
  ),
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
