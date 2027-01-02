import { Schema } from "effect";
import { moneyCodec } from "../../shared/money/money";
import { plainDateStringSchema } from "../../shared/utils/temporal";
import { workspaceReservationIdSchema } from "../reservation/persistence-contracts";

const preparedOffice = Schema.Struct({
  startsOn: plainDateStringSchema,
  endsOn: plainDateStringSchema,
  seats: Schema.Int,
  total: moneyCodec,
  regularPrice: Schema.optionalKey(moneyCodec),
  discount: Schema.optionalKey(moneyCodec),
});

const ready = {
  orderId: workspaceReservationIdSchema,
  redirectUrl: Schema.String,
  expiresAt: Schema.String,
  preparedOffice: Schema.optionalKey(preparedOffice),
};

const realHold = {
  ...ready,
  payStateToken: Schema.String,
  referralApplied: Schema.optionalKey(Schema.Literal(true)),
};

export const preparePayStateResultSchema = Schema.Union([
  Schema.Struct({
    ...realHold,
    status: Schema.Literal("ready"),
  }),
  Schema.Struct({
    ...realHold,
    status: Schema.Literal("pricing_changed"),
    affectedProductKeys: Schema.Array(Schema.String),
  }),
  Schema.Struct({
    ...ready,
    status: Schema.Literal("ready"),
    reviewSandbox: Schema.Literal(true),
  }),
  Schema.Struct({
    status: Schema.Literal("error"),
    message: Schema.String,
    reason: Schema.optionalKey(Schema.Literal("entry_pack_unavailable")),
    earlierBookingReleased: Schema.optionalKey(Schema.Literal(true)),
  }),
]);

export const preparePayStateResponseSchema = Schema.Union([
  preparePayStateResultSchema,
  /**
   * The same submission already made this booking, and its payment is under way
   * or done. A website from before this status shows its usual failure message.
   */
  Schema.Struct({
    status: Schema.Literal("existing_booking"),
    orderId: workspaceReservationIdSchema,
  }),
  Schema.Struct({
    status: Schema.Literal("rejected"),
    reason: Schema.Literals([
      "unavailable",
      "entry_pack_unavailable",
      "undeliverable",
      "unauthenticated",
      "deletion_pending",
      "not_booked",
    ]),
    /**
     * The customer's earlier booking was released. With `unavailable` the new
     * selection is taken; `not_booked` is any other failure after a release.
     */
    earlierBookingReleased: Schema.optionalKey(Schema.Literal(true)),
  }),
]);
