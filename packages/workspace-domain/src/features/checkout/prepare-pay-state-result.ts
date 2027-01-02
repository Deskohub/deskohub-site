import { Schema } from "effect";
import { moneyCodec } from "../../shared/money/money";
import { plainDateStringSchema } from "../../shared/utils/temporal";
import { customerAccountIdSchema } from "../account/customer-account";
import { workspaceReservationIdSchema } from "../reservation/persistence-contracts";
import { existingBookingSchema } from "./existing-booking";

const preparedOffice = Schema.Struct({
  startsOn: plainDateStringSchema,
  endsOn: plainDateStringSchema,
  seats: Schema.Int,
  total: moneyCodec,
  regularPrice: Schema.optionalKey(moneyCodec),
  discount: Schema.optionalKey(moneyCodec),
});

/**
 * The account the backend authenticated this request as. The page that asked
 * shows or follows the answer only for that account. A backend from before
 * this field leaves it out.
 */
const accountId = Schema.optionalKey(customerAccountIdSchema);

const ready = {
  accountId,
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
   * The customer already has this booking, and its payment is under way or
   * done, so nothing was booked. A website from before this status shows its
   * usual failure message. A backend that only knows bookings of the same
   * submission leaves `payment` out.
   */
  Schema.Struct({
    status: Schema.Literal("existing_booking"),
    accountId,
    ...existingBookingSchema.fields,
    payment: Schema.optionalKey(existingBookingSchema.fields.payment),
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
