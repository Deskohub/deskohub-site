import { Schema } from "effect";

/**
 * What a stored customer value means beyond its JSON type, so an email can
 * word it in the recipient's language. The value itself stays as the
 * administration API returns it, which keeps it sortable.
 */
export const EmailValueFormat = Schema.Literals([
  "instant",
  "date",
  "reservation-family",
  "reservation-purpose",
  "reservation-status-group",
  "withdrawal-settlement",
  "payment-state",
  "refund-state",
  "promotion-claim-state",
  "amount",
  "basis-points",
]);
export type EmailValueFormat = typeof EmailValueFormat.Type;

/** The formats of one value's scalars by dotted path; a scalar's own is `""`. */
export const EmailValueFormats = Schema.Record(Schema.String, EmailValueFormat);
export type EmailValueFormats = typeof EmailValueFormats.Type;

/** Fallback replaces the whole value/component, including scalar references into a missing record. */
export const EmailValueSnapshot = Schema.Union([
  Schema.TaggedStruct("Resolved", {
    value: Schema.Json,
    /**
     * Frozen with the value, so a retry words it as the first attempt did.
     * Values prepared before formats existed have none and show as stored.
     */
    formats: Schema.optionalKey(EmailValueFormats),
  }),
  Schema.TaggedStruct("Fallback", { text: Schema.String }),
]);
export type EmailValueSnapshot = typeof EmailValueSnapshot.Type;
