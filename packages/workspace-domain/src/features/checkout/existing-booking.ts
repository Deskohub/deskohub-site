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

/**
 * Sent by a caller that can show its customer a booking they already have and
 * ask whether they want another one. Only such a caller is asked: a checkout
 * that repeats a booking being paid or paid then books nothing and answers
 * with that booking. Without it, a new checkout books beside the others.
 */
export const ownBookingChoiceSchema = Schema.Struct({
  /** The customer's own booking they were shown and want another one beside. */
  besides: Schema.optionalKey(workspaceReservationIdSchema),
});

export type OwnBookingChoice = typeof ownBookingChoiceSchema.Type;
