import { Schema } from "effect";
import { type OrderId, orderIdSchema } from "../order/order";
import { storedCoworkReservationDetailsSchema } from "./cowork-reservation-product";
import { storedMeetingRoomReservationDetailsSchema } from "./meeting-room-reservation";
import { storedOfficeReservationDetailsSchema } from "./office-reservation";
import { storedTableReservationDetailsSchema } from "./table-reservation-product";

export const workspaceReservationIdSchema = Schema.NonEmptyString.pipe(
  Schema.brand("WorkspaceReservationId")
).annotate({
  identifier: "WorkspaceReservationId",
  description: "Opaque identifier for a persisted workspace reservation.",
});

export type WorkspaceReservationId = Schema.Schema.Type<
  typeof workspaceReservationIdSchema
>;

export const storedWorkspaceReservationDetailsSchema = Schema.Union([
  storedCoworkReservationDetailsSchema,
  storedMeetingRoomReservationDetailsSchema,
  storedOfficeReservationDetailsSchema,
  storedTableReservationDetailsSchema,
]).annotate({
  identifier: "StoredWorkspaceReservationDetails",
  description:
    "App-owned reservation-family details persisted without provider-owned facts.",
});

export type StoredWorkspaceReservationDetails =
  typeof storedWorkspaceReservationDetailsSchema.Type;

const decodeOrderId = Schema.decodeOption(orderIdSchema);
export const findReservationOrderId = (reservationId: WorkspaceReservationId) =>
  decodeOrderId(reservationId);

/** The reservation ID carried by an order already known to be a reservation. */
export const reservationIdForOrder = (
  orderId: OrderId
): WorkspaceReservationId => workspaceReservationIdSchema.make(orderId);
