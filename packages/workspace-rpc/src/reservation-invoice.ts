import { Schema } from "effect";
import { Rpc, RpcGroup } from "effect/rpc";
import { CallerContext } from "./caller";

export const ReservationInvoiceStateRequest = Schema.Struct({
  orderId: Schema.NonEmptyString,
});

export const ReservationInvoiceState = Schema.Literals([
  "create",
  "issued",
  "cancelled",
  "unavailable",
]);

export class ReservationInvoiceUnavailable extends Schema.TaggedError<ReservationInvoiceUnavailable>()(
  "ReservationInvoiceUnavailable",
  {}
) {}

export class ReservationInvoiceRpcs extends RpcGroup.make(
  Rpc.make("ReservationInvoice.state", {
    payload: ReservationInvoiceStateRequest,
    success: ReservationInvoiceState,
    error: ReservationInvoiceUnavailable,
  })
).middleware(CallerContext) {}
