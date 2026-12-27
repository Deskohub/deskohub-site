import { Data } from "effect";

/** The fields of a booking selection a rejection can point at. */
export type BookingSelectionField =
  | "family"
  | "date"
  | "endDate"
  | "startTime"
  | "endTime"
  | "duration"
  | "seats"
  | "tier"
  | "stay"
  | "coffee"
  | "monitorOption"
  | "earlySetup";

/** Why the booking pages would not accept a selection. */
export type BookingSelectionRejection =
  | { readonly kind: "invalid-field"; readonly field: BookingSelectionField }
  | {
      /** The dates the selection could take instead, inclusive. */
      readonly kind: "date-out-of-range";
      readonly earliest: string;
      readonly latest: string;
    }
  | { readonly kind: "office-closed" }
  | { readonly kind: "table-closed" };

/**
 * A selection the booking pages would not accept. Provider and capacity
 * lookups that fail along the way keep their own errors instead.
 */
export class BookingSelectionRejected extends Data.TaggedError(
  "BookingSelectionRejected"
)<{ readonly reason: BookingSelectionRejection }> {
  static invalidField = (field: BookingSelectionField) =>
    new BookingSelectionRejected({ reason: { kind: "invalid-field", field } });

  static dateOutOfRange = (range: {
    readonly earliest: string;
    readonly latest: string;
  }) =>
    new BookingSelectionRejected({
      reason: { kind: "date-out-of-range", ...range },
    });

  static officeClosed = () =>
    new BookingSelectionRejected({ reason: { kind: "office-closed" } });
}
