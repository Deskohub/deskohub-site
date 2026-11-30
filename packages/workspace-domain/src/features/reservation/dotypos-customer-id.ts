import { Schema } from "effect";

/** Opaque identifier assigned to a Dotypos customer. */
export const DotyposCustomerIdSchema = Schema.Trim.check(Schema.isNonEmpty())
  .pipe(Schema.brand("DotyposCustomerId"))
  .annotate({
    identifier: "DotyposCustomerId",
    description: "Opaque identifier assigned to a Dotypos customer.",
  });
export type DotyposCustomerId = typeof DotyposCustomerIdSchema.Type;
