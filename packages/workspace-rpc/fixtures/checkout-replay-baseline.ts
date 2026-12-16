import { Schema } from "effect-rpc-baseline";

// #1877 made both keys optional on the wire before the backend stopped
// sending them. Keep missing keys absent here so the fixture comparison
// catches a server that still sends a replay field, even an empty array.
const CheckoutQueuePublication = Schema.Struct({
  topic: Schema.Literals([
    "workspace-paid-fulfillment",
    "workspace-fio-account-poll",
    "workspace-late-payment-recovery",
  ]),
  message: Schema.JsonObject,
  options: Schema.Struct({
    idempotencyKey: Schema.NonEmptyString,
    delaySeconds: Schema.optionalKey(Schema.Number),
    retentionSeconds: Schema.optionalKey(Schema.Number),
  }),
});

export const publications = Schema.optionalKey(
  Schema.Array(CheckoutQueuePublication)
);

export const cleanup = Schema.optionalKey(
  Schema.Array(
    Schema.Struct({
      orderId: Schema.NonEmptyString,
      reservationHoldExpiresAt: Schema.NonEmptyString,
    })
  )
);
