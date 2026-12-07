import { Schema } from "effect";

/** Opaque identifier assigned to a Dotypos reservation. */
export const DotyposReservationIdSchema = Schema.Trim.check(Schema.isNonEmpty())
  .pipe(Schema.brand("DotyposReservationId"))
  .annotate({
    identifier: "DotyposReservationId",
    description: "Opaque identifier assigned to a Dotypos reservation.",
  });
export type DotyposReservationId = typeof DotyposReservationIdSchema.Type;
