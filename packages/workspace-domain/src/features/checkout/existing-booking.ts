import { Schema } from "effect";
import { workspaceReservationIdSchema } from "../reservation/persistence-contracts";

/** The customer's own booking that a checkout would have repeated. */
export const existingBookingSchema = Schema.Struct({
  orderId: workspaceReservationIdSchema,
  payment: Schema.Literals(["pending", "paid"]),
  /** Another one can't be booked: nothing else is free at that time. */
  noOtherPlace: Schema.optionalKey(Schema.Literal(true)),
});

export type ExistingBooking = typeof existingBookingSchema.Type;
