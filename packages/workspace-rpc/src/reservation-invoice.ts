import { Schema } from "effect";
import { Rpc, RpcGroup, RpcMiddleware } from "effect/rpc";
import { InvoiceBuyerAddress } from "./admin-invoices";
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

/** Creates the paid reservation's invoice for this address, or resends it. */
export const ReservationInvoiceManageRequest = Schema.Union([
  Schema.Struct({
    operation: Schema.Literal("create"),
    orderId: Schema.NonEmptyString,
    address: InvoiceBuyerAddress,
  }),
  Schema.Struct({
    operation: Schema.Literal("resend"),
    orderId: Schema.NonEmptyString,
  }),
]);

export const ReservationInvoiceManageOutcome = Schema.Union([
  Schema.Struct({
    status: Schema.Literals(["created", "already-issued"]),
    delivered: Schema.Boolean,
  }),
  Schema.Struct({ status: Schema.Literal("resent") }),
]);

/** The last middleware runs first, before CallerContext reads a session. */
export class RequireReservationInvoiceHost extends RpcMiddleware.Service<RequireReservationInvoiceHost>()(
  "@deskohub/workspace-rpc/RequireReservationInvoiceHost",
  {
    error: ReservationInvoiceUnavailable,
  }
) {}

export class ReservationInvoiceRpcs extends RpcGroup.make(
  Rpc.make("ReservationInvoice.state", {
    payload: ReservationInvoiceStateRequest,
    success: ReservationInvoiceState,
    error: ReservationInvoiceUnavailable,
  }),
  Rpc.make("ReservationInvoice.manage", {
    payload: ReservationInvoiceManageRequest,
    success: ReservationInvoiceManageOutcome,
    error: ReservationInvoiceUnavailable,
  })
)
  .middleware(CallerContext)
  .middleware(RequireReservationInvoiceHost) {}
